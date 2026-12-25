/**
 * `backupkit init` tests: writes the starter (the exact text from
 * config/internal/starter.ts - never a second copy), refuses overwrite
 * without --force (also for a sibling config.json), resolves the write path
 * per identity/env, and prints exactly three lines. Uses the in-memory file
 * seam - nothing is written outside the fake map.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { STARTER_CONFIG } from "../../config/internal/starter.js";
import { initPath } from "../internal/commands/init.js";
import { main } from "../main.js";
import { fakeDeps } from "./fakes.js";

describe("path resolution", () => {
    it("uses --config, then $BACKUPKIT_CONFIG, then the identity default", () => {
        const root = fakeDeps({ euid: 0, env: { BACKUPKIT_CONFIG: "/env/config.jsonc" } });
        expect(initPath("/cli/config.jsonc", root.deps)).toBe("/cli/config.jsonc");
        expect(initPath(undefined, root.deps)).toBe("/env/config.jsonc");
        // It made a folder called "~", and every other command looked in the home directory.
        const home = fakeDeps({ env: { BACKUPKIT_CONFIG: "~/bk/config.jsonc", HOME: "/home/dev" } });
        expect(initPath(undefined, home.deps)).toBe("/home/dev/bk/config.jsonc");

        const plainRoot = fakeDeps({ euid: 0 });
        expect(initPath(undefined, plainRoot.deps)).toBe("/etc/backupkit/config.jsonc");

        const user = fakeDeps({ euid: 501, env: { HOME: "/home/dev" } });
        expect(initPath(undefined, user.deps)).toBe("/home/dev/.backupkit/config.jsonc");
    });

    // It wrote a FILE called /etc/backupkit, where the folder belongs.
    it.each([["--config"], ["$BACKUPKIT_CONFIG"]])("refuses a folder in %s", async (by) => {
        const folder = "/etc/backupkit/";
        const h = fakeDeps({ env: by === "--config" ? {} : { BACKUPKIT_CONFIG: folder } });
        expect(await main(["init", ...(by === "--config" ? ["--config", folder] : [])], h.deps)).toBe(64);
        expect(h.err.join("\n")).toContain("/etc/backupkit/ is a folder - name the file too: /etc/backupkit/config.jsonc");
        expect([...h.fileMap]).toEqual([]);
    });

    // "A config already exists at /etc/backupkit", and with --force it was "illegal operation on a directory".
    it("refuses a folder that is there, also without the slash and with --force", async () => {
        const h = fakeDeps();
        const { exists } = h.deps.files;
        h.deps.files.exists = (path) => path === "/etc/backupkit" || path === "/etc/backupkit/." || exists(path);
        expect(await main(["init", "--force", "--config", "/etc/backupkit"], h.deps)).toBe(64);
        expect(h.err.join("\n")).toContain("/etc/backupkit is a folder - name the file too: /etc/backupkit/config.jsonc");
        expect([...h.fileMap]).toEqual([]);
    });

    it("ignores XDG_CONFIG_HOME - the user config lives in ~/.backupkit", () => {
        const xdg = fakeDeps({ euid: 501, env: { HOME: "/home/dev", XDG_CONFIG_HOME: "/xdg" } });
        expect(initPath(undefined, xdg.deps)).toBe("/home/dev/.backupkit/config.jsonc");
    });

    it("falls back to os.homedir() (never a literal '~') when HOME is unset", () => {
        const noHome = fakeDeps({ euid: 501, env: {} });
        expect(initPath(undefined, noHome.deps)).toBe(join(homedir(), ".backupkit", "config.jsonc"));
    });
});

describe("writing", () => {
    // It said "check it with: backupkit check", and that found the one of the machine, and called it ready.
    it.each([
        ["config.jsonc", {}, " --config /home/dev/.backupkit/config.jsonc"],
        ["config.json", {}, " --config /home/dev/.backupkit/config.jsonc"],
        ["config.json", { BACKUPKIT_CONFIG: "/home/dev/.backupkit/config.jsonc" }, ""],
        ["other.jsonc", {}, ""],
    ])("next to /etc/backupkit/%s with %j", async (name, env, flag) => {
        const h = fakeDeps({ euid: 501, env: { HOME: "/home/dev", ...env }, files: { [`/etc/backupkit/${name}`]: "{}" } });
        expect(await main(["init"], h.deps)).toBe(0);
        expect(h.out[1]).toBe(`Next, edit it to describe your backups, then check it with: backupkit check${flag}`);
    });

    it("writes the starter verbatim and prints three lines", async () => {
        const h = fakeDeps();
        expect(await main(["init", "--config", "/tmp/bk/config.jsonc"], h.deps)).toBe(0);
        expect(h.fileMap.get("/tmp/bk/config.jsonc")).toBe(STARTER_CONFIG);
        expect(h.out).toEqual([
            "Wrote a starter config to /tmp/bk/config.jsonc",
            // Without the path both of them look at another config, or at none.
            "Next, edit it to describe your backups, then check it with: backupkit check --config /tmp/bk/config.jsonc",
            "Then register the daemon with: sudo backupkit service install --config /tmp/bk/config.jsonc",
        ]);
        expect(h.err).toEqual([]);
        // 0775 with the umask of many Linux users, which the next command refuses.
        expect(h.mkdirs).toEqual([{ path: "/tmp/bk", mode: 0o755 }]);
    });

    it.each([
        { as: "root", euid: 0, env: {}, check: "backupkit check", install: "sudo backupkit service install" },
        {
            as: "a user",
            euid: 501,
            env: { HOME: "/home/dev" },
            check: "backupkit check",
            install: "sudo backupkit service install --config /home/dev/.backupkit/config.jsonc",
        },
        {
            as: "$BACKUPKIT_CONFIG",
            euid: 501,
            env: { BACKUPKIT_CONFIG: "/bk/config.jsonc" },
            check: "backupkit check",
            install: "sudo backupkit service install --config /bk/config.jsonc",
        },
    ])("prints commands that find the file it wrote for $as", async ({ euid, env, check, install }) => {
        const h = fakeDeps({ euid, env });
        expect(await main(["init"], h.deps)).toBe(0);
        expect(h.out[1].split("with: ")[1]).toBe(check);
        expect(h.out[2].split("with: ")[1]).toBe(install);
    });

    // `--config "$CFG"` with CFG not set wrote to the default place instead.
    it("refuses an empty --config", async () => {
        const h = fakeDeps();
        expect(await main(["init", "--config", ""], h.deps)).toBe(2);
        expect(h.err.join("\n")).toContain("config file path is empty");
        expect(h.fileMap.size).toBe(0);
    });

    it("refuses to overwrite an existing config without --force", async () => {
        const h = fakeDeps({ files: { "/tmp/bk/config.jsonc": "old" } });
        expect(await main(["init", "--config", "/tmp/bk/config.jsonc"], h.deps)).toBe(1);
        expect(h.err).toEqual(["A config already exists at /tmp/bk/config.jsonc. Pass --force to overwrite it."]);
        expect(h.fileMap.get("/tmp/bk/config.jsonc")).toBe("old");
    });

    it("refuses when a sibling config.json exists (would trip the keep-one rule)", async () => {
        const h = fakeDeps({ files: { "/tmp/bk/config.json": "old" } });
        expect(await main(["init", "--config", "/tmp/bk/config.jsonc"], h.deps)).toBe(1);
        expect(h.err).toEqual(["A config already exists at /tmp/bk/config.json. Pass --force to overwrite it."]);
    });

    // `init --config config.json` wrote one next to it, and then every command said "both exist - keep one".
    it("refuses when a sibling config.jsonc exists as well, and no other name", async () => {
        const h = fakeDeps({ files: { "/tmp/bk/config.jsonc": "old" } });
        expect(await main(["init", "--config", "/tmp/bk/config.json"], h.deps)).toBe(1);
        expect(h.err).toEqual(["A config already exists at /tmp/bk/config.jsonc. Pass --force to overwrite it."]);
        expect(await main(["init", "--config", "/tmp/bk/web.json"], h.deps)).toBe(0);
        expect(h.fileMap.get("/tmp/bk/web.json")).toBe(STARTER_CONFIG);
    });

    it("overwrites with --force", async () => {
        const h = fakeDeps({ files: { "/tmp/bk/config.jsonc": "old" } });
        expect(await main(["init", "--config", "/tmp/bk/config.jsonc", "--force"], h.deps)).toBe(0);
        expect(h.fileMap.get("/tmp/bk/config.jsonc")).toBe(STARTER_CONFIG);
    });

    // It wrote config.jsonc beside it, and then every command refused to choose between the two.
    it("--force overwrites the config.json that is there instead of adding a second config", async () => {
        const h = fakeDeps({ files: { "/tmp/bk/config.json": "old" } });
        expect(await main(["init", "--config", "/tmp/bk/config.jsonc", "--force"], h.deps)).toBe(0);
        expect(h.fileMap.get("/tmp/bk/config.json")).toBe(STARTER_CONFIG);
        expect(h.fileMap.has("/tmp/bk/config.jsonc")).toBe(false);
        expect(h.out[0]).toBe("Wrote a starter config to /tmp/bk/config.json");
    });

    // It overwrote one of them, and every command after it refused to choose.
    it.each([[], ["--force"]])("changes nothing when there are both (%j)", async (...flags) => {
        for (const name of ["config.jsonc", "config.json"]) {
            const files = { "/tmp/bk/config.json": "one", "/tmp/bk/config.jsonc": "two" };
            const h = fakeDeps({ files });
            expect(await main(["init", "--config", `/tmp/bk/${name}`, ...flags.flat()], h.deps)).toBe(1);
            expect(h.err).toEqual([expect.stringMatching(/^There are two configs, \/tmp\/bk\/config\.jsonc? and \/tmp\/bk\/config\.jsonc?, and every command refuses to choose\. Delete or rename one of them first\.$/)]);
            expect(Object.fromEntries(h.fileMap)).toMatchObject(files);
        }
    });
});
