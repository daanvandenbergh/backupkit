import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { mergedNames, withExcludeFile } from "../internal/local-files.js";

describe("withExcludeFile", () => {
    it("writes one pattern per path, byte for byte, and escapes only where rsync reads escapes", async () => {
        const paths = ["plain", "back\\slash", "wild\\[1]*?", "caf\xe9", "new\nline", ' "quoted" '];
        const { content, mode, file } = await withExcludeFile(paths, async (file = "") => ({
            content: await readFile(file, "latin1"),
            mode: (await stat(file)).mode & 0o777,
            file,
        }));
        expect(content.split("\0")).toEqual(["/plain", "/back\\slash", "/wild\\\\\\[1]\\*\\?", "/caf\xe9", "/new\nline", '/ "quoted" ']);
        expect(mode).toBe(0o600);
        expect(existsSync(dirname(file))).toBe(false);
    });

    it("needs no file when there is nothing to leave out", async () => {
        expect(await withExcludeFile([], async (file) => file)).toBeUndefined();
    });

    it("cleans up when the pass fails", async () => {
        let file = "";
        const failed = withExcludeFile(["a"], async (path = "") => {
            file = path;
            throw new Error("rsync died");
        });
        await expect(failed).rejects.toThrow("rsync died");
        expect(file).not.toBe("");
        expect(existsSync(dirname(file))).toBe(false);
    });
});

describe("mergedNames", () => {
    let dir = "";
    /** Whether the disk the tests run on ignores case: true on a normal Mac, false on a normal Linux. */
    let ignoresCase = false;

    beforeEach(async () => {
        dir = await mkdtemp(join(tmpdir(), "backupkit-merged-"));
        await writeFile(join(dir, "readme"), "x");
        ignoresCase = existsSync(join(dir, "README"));
        await mkdir(join(dir, "sub"));
        await writeFile(join(dir, "sub", "file"), "x");
        await symlink("nowhere", join(dir, "sub", "link"));
    });

    afterEach(async () => {
        await rm(dir, { recursive: true, force: true });
    });

    it("counts what rsync says it wrote and the disk does not have", async () => {
        // The directory itself, readme, sub, sub/file, sub/link.
        expect(await mergedNames(dir, 5)).toBe(0);
        expect(await mergedNames(dir, 7)).toBe(ignoresCase ? 2 : 0);
    });

    it("never claims a loss from an entry too many", async () => {
        expect(await mergedNames(dir, 3)).toBe(0);
    });

    it("tries the case of a name that is really there, and only on that entry", async () => {
        const plain = join(dir, "digits");
        await mkdir(plain);
        await writeFile(join(plain, "123"), "x");
        // No letter to try: it counts, so a real loss is still found.
        expect(await mergedNames(plain, 3)).toBe(1);
        expect(await mergedNames(plain, 2)).toBe(0);
    });

    it("says nothing about a directory it cannot list", async () => {
        expect(await mergedNames(join(dir, "missing"), 5)).toBe(0);
    });
});
