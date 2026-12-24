import { mkdtemp, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { ExecResult } from "../../exec/exec.js";
import { Logger } from "../../shared/logger.js";
import { hasDecomposed, isDecomposed, listsDecomposed, spellings } from "../internal/local-files.js";
import { type ExecFn, fitToDisk, nameOptions, type TransferSpec } from "../rsync.js";

vi.mock("node:fs/promises", async (importOriginal) => {
    const real = await importOriginal<typeof import("node:fs/promises")>();
    return { ...real, mkdir: vi.fn(real.mkdir), readdir: vi.fn(real.readdir) };
});

const ICONV = "--iconv=UTF-8-MAC,UTF-8";
/** `é` as one character, as Linux writes it. */
const COMPOSED = "\u00e9";
/** `é` as an `e` with an accent added to it, as HFS+ lists it. */
const DECOMPOSED = "e\u0301";

let dir = "";

/**
 * Pretend to run on a Mac with a disk of another kind: `list` turns the real
 * names in a folder into the ones that such a disk shows.
 */
async function pretend(list: (names: string[]) => string[], platform: NodeJS.Platform = "darwin"): Promise<void> {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    const real = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).readdir;
    vi.mocked(readdir).mockImplementation((async (path: string, options?: { withFileTypes: true }) =>
        options === undefined ? list(await real(path)) : real(path, options)) as unknown as typeof readdir);
}

/** What HFS+, exFAT and FAT do on a Mac. */
const asMacDisk = (names: string[]): string[] => names.map((name) => name.normalize("NFD"));

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "backupkit-names-"));
});

afterEach(async () => {
    vi.restoreAllMocks();
    vi.mocked(readdir).mockReset();
    vi.mocked(mkdir).mockReset();
    const real = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(readdir).mockImplementation(real.readdir);
    vi.mocked(mkdir).mockImplementation(real.mkdir);
    await rm(dir, { recursive: true, force: true });
});

describe("isDecomposed", () => {
    it.each([
        ["the name as it was made", [COMPOSED], false],
        ["the same name with its accent apart", [DECOMPOSED], true],
        ["both, so the disk keeps them apart", [COMPOSED, DECOMPOSED], false],
        ["other names only", ["a", "b"], false],
        ["nothing", [], false],
    ])("%s", (_label, names, expected) => {
        expect(isDecomposed(COMPOSED, names)).toBe(expected);
    });
});

describe("listsDecomposed", () => {
    it("asks the disk, and leaves nothing behind", async () => {
        const real = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).readdir;
        await pretend(asMacDisk);
        expect(await listsDecomposed(dir)).toBe(true);
        await pretend((names) => names);
        expect(await listsDecomposed(dir)).toBe(false);
        expect(await real(dir)).toEqual([]);
    });

    it("only a Mac does it", async () => {
        await pretend(asMacDisk, "linux");
        expect(await listsDecomposed(dir)).toBe(false);
        expect(mkdir).not.toHaveBeenCalled();
    });

    it("names are taken as listed where it cannot try", async () => {
        await pretend(asMacDisk);
        expect(await listsDecomposed(join(dir, "gone"))).toBe(false);
        vi.mocked(readdir).mockRejectedValue(new Error("EIO"));
        expect(await listsDecomposed(dir)).toBe(false);
        const real = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).readdir;
        expect(await real(dir)).toEqual([]);
    });
});

describe("hasDecomposed", () => {
    it("looks at every level, and at nothing but names", async () => {
        await mkdir(join(dir, "sub", "deep"), { recursive: true });
        await writeFile(join(dir, "sub", "plain"), DECOMPOSED);
        expect(await hasDecomposed(dir)).toBe(false);
        await writeFile(join(dir, "sub", "deep", `caf${DECOMPOSED}`), "x");
        expect(await hasDecomposed(dir)).toBe(true);
    });

    it("a folder nobody can look into may have one", async () => {
        expect(await hasDecomposed(join(dir, "gone"))).toBe(true);
    });
});

describe("spellings", () => {
    /** The byte string of a text, as rsync's own output gives it. */
    const bytes = (text: string): string => Buffer.from(text, "utf8").toString("latin1");

    it("a name without accents has one", () => {
        expect(spellings("docs/a [1].txt")).toEqual(["docs/a [1].txt"]);
    });

    it.each([COMPOSED, DECOMPOSED])("both ways to write an accent, the given one first (%#)", (given) => {
        const all = spellings(bytes(`caf${given}/x`));
        expect(all[0]).toBe(bytes(`caf${given}/x`));
        expect(new Set(all)).toEqual(new Set([bytes(`caf${COMPOSED}/x`), bytes(`caf${DECOMPOSED}/x`)]));
    });

    // U+2126 (ohm) and U+F900 are such signs: a Mac disk keeps them.
    it("signs that a Mac disk leaves alone stay as they are in one of them", () => {
        for (const sign of ["\u2126", "\uf900"]) {
            expect(spellings(bytes(`${sign}${COMPOSED}`))).toContain(bytes(`${sign}${DECOMPOSED}`));
        }
    });

    it("a name that is not UTF-8 keeps its bytes", () => {
        expect(spellings("caf\xe9")[0]).toBe("caf\xe9");
    });
});

/** One finished rsync. */
function res(overrides: Partial<ExecResult> = {}): ExecResult {
    return { exitCode: 0, signal: null, stdout: "", stderr: "", timedOut: false, durationMs: 1, truncated: false, ...overrides };
}

/** An rsync that always ends in `result`, and the arguments it was called with. */
function rsync(result: ExecResult): { execFn: ExecFn; calls: (readonly string[])[] } {
    const calls: (readonly string[])[] = [];
    return { execFn: async (_bin, args) => (calls.push(args), result), calls };
}

/** What an rsync without iconv says: the one here, and the one at the other end. */
const CANNOT = [
    res({ exitCode: 4, stderr: "rsync: --iconv=UTF-8-MAC,UTF-8: this rsync was built without iconv support" }),
    res({ exitCode: 1, stderr: "rsync: --iconv=UTF-8: unknown option\nrsync error: syntax or usage error (code 1)" }),
];

describe("fitToDisk", () => {
    const lines: string[] = [];
    const log = new Logger({ level: "debug", stdout: { write: (line) => void lines.push(line) }, stderr: { write: (line) => void lines.push(line) } });

    /** A pull into `dir`, as a mirror or as a snapshot in it. */
    const spec = (kind: "mirror" | "snapshot"): TransferSpec => ({
        src: { kind: "remote", remote: { kind: "alias", restrictedShell: false, name: "srv", alias: "srv" }, path: "/src" },
        dst: { kind: "local", path: kind === "mirror" ? dir : join(dir, "2026-08-10T031500Z.partial") },
        options: { compress: false, bwlimit: null, ioTimeoutSec: 600, xattrs: false, preserveOwnership: true, preserveDevices: false, remoteRsyncBin: "/opt/rsync" },
        exclude: ["*.tmp"],
        sshTokens: ["ssh"],
        linkDestBase: kind === "mirror" ? null : "2026-08-09T031500Z",
        fakeSuper: true,
        ...(kind === "mirror" ? { mirror: { maxDelete: 0 } } : {}),
    });

    beforeEach(() => void (lines.length = 0));

    it.each(["mirror", "snapshot"] as const)("converts names for a disk that decomposes them (%s)", async (kind) => {
        await pretend(asMacDisk);
        const { execFn, calls } = rsync(res());
        expect(await fitToDisk({ rsyncBin: "/bin/rsync", spec: spec(kind), log, execFn })).toEqual({ ...spec(kind), decomposed: true });
        // The real source and ssh, but nothing that could touch the copy.
        expect(calls).toHaveLength(1);
        expect(calls[0]).toEqual(expect.arrayContaining([ICONV, "--dry-run", "--exclude=*", "--rsync-path=/opt/rsync", "srv:/src/"]));
        expect(calls[0].join(" ")).not.toContain(dir);
        expect(calls[0].join(" ")).not.toContain("--link-dest");
    });

    it("any other disk needs nothing, and no rsync is started for it", async () => {
        await pretend((names) => names);
        const { execFn, calls } = rsync(res());
        expect(await fitToDisk({ rsyncBin: "/bin/rsync", spec: spec("mirror"), log, execFn })).toEqual(spec("mirror"));
        expect(calls).toEqual([]);
    });

    it("nothing is known about a disk on another machine", async () => {
        await pretend(asMacDisk);
        const push: TransferSpec = { ...spec("mirror"), src: { kind: "local", path: "/src" }, dst: spec("mirror").src };
        expect(await fitToDisk({ rsyncBin: "/bin/rsync", spec: push, log, execFn: rsync(res()).execFn })).toEqual(push);
        expect(mkdir).not.toHaveBeenCalled();
    });

    it("a failure that is about something else is left to the run itself", async () => {
        await pretend(asMacDisk);
        for (const other of [res({ exitCode: 255, stderr: "Connection refused" }), res({ exitCode: 23, stderr: 'rsync: change_dir "/iconv" failed' })]) {
            expect(await fitToDisk({ rsyncBin: "/bin/rsync", spec: spec("mirror"), log, execFn: rsync(other).execFn })).toMatchObject({ decomposed: true });
        }
    });

    describe.each(CANNOT)("an rsync that cannot convert names (exit $exitCode)", (result) => {
        it("a snapshot is made as it is", async () => {
            await pretend(asMacDisk);
            await writeFile(join(dir, `caf${DECOMPOSED}`), "x");
            expect(await fitToDisk({ rsyncBin: "/bin/rsync", spec: spec("snapshot"), log, execFn: rsync(result).execFn })).toEqual(spec("snapshot"));
            expect(lines.some((line) => line.includes("DEBUG") && line.includes("cannot convert names"))).toBe(true);
        });

        it("a mirror is refused as soon as its copy has a name with an accent, before anything is deleted", async () => {
            await pretend(asMacDisk);
            const run = () => fitToDisk({ rsyncBin: "/bin/rsync", spec: spec("mirror"), log, execFn: rsync(result).execFn });
            expect(await run()).toEqual(spec("mirror"));
            await writeFile(join(dir, `caf${DECOMPOSED}`), "x");
            await expect(run()).rejects.toMatchObject({ code: "transfer", retriable: false, message: expect.stringContaining("Nothing was changed") as string });
        });
    });
});

describe("nameOptions", () => {
    it("reads names from a disk that decomposes them as they were at the source", async () => {
        await pretend(asMacDisk);
        const { execFn, calls } = rsync(res());
        expect(await nameOptions("/bin/rsync", dir, execFn)).toEqual([ICONV]);
        expect(calls[0]).toEqual(expect.arrayContaining([ICONV, "--dry-run"]));
    });

    it("gives them as the disk lists them when this rsync cannot convert", async () => {
        await pretend(asMacDisk);
        expect(await nameOptions("/bin/rsync", dir, rsync(CANNOT[0]).execFn)).toEqual([]);
    });

    it("any other disk needs nothing", async () => {
        await pretend((names) => names);
        const { execFn, calls } = rsync(res());
        expect(await nameOptions("/bin/rsync", dir, execFn)).toEqual([]);
        expect(calls).toEqual([]);
    });
});
