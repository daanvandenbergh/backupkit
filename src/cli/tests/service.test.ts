/**
 * Lifecycle-verb tables against fake systemctl/launchctl (no real process is
 * ever spawned; the fake exec records argv): root refusal, install writing
 * the unit + reload/enable, idempotent start/stop messages, not-installed
 * exit 1 naming `service install`, macOS bootstrap/bootout forms,
 * and `service status` merging the unit header with the engine's rows.
 */

import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { ResolvedConfig } from "../../config/types.js";
import { ConfigError } from "../../shared/errors.js";
import { main } from "../main.js";
import {
    hasAliasRemote,
    LAUNCHD_PLIST_PATH,
    launchdPlist,
    NEWSYSLOG_CONF_PATH,
    readWritePathsOf,
    serviceNode,
    SYSTEMD_UNIT_PATH,
    systemdUnit,
} from "../internal/service/units.js";
import { fakeDeps, makeConfig, makeExecResult, makeTarget } from "./fakes.js";

/** The default fixture config `fakeDeps` hands out. */
function defaultConfig(): ResolvedConfig {
    return makeConfig({
        configPath: "/etc/backupkit/config.jsonc",
        stateDir: "/var/lib/backupkit",
        targets: [makeTarget()],
    });
}

/**
 * The files an UP-TO-DATE install would have left on disk for `config`. Seeding
 * these (rather than a placeholder string) is what makes a lifecycle test
 * exercise the no-drift path: every verb that starts the daemon re-derives the
 * unit from the config and refreshes it when it differs.
 */
function installedFiles(platform: string, config: ResolvedConfig = defaultConfig()): Record<string, string> {
    const base = { nodeBin: "/usr/bin/node", cliPath: "/opt/backupkit/dist/cli/main.js", configPath: config.configPath };
    if (platform === "darwin") {
        return { [LAUNCHD_PLIST_PATH]: launchdPlist(base) };
    }
    return {
        [SYSTEMD_UNIT_PATH]: systemdUnit({
            ...base,
            readWritePaths: readWritePathsOf(config),
            aliasRemote: hasAliasRemote(config),
            makesDevices: false,
        }),
    };
}

describe("verb parsing and root requirement", () => {
    it("rejects a missing or unknown verb with exit 64 listing the verbs", async () => {
        for (const argv of [["service"], ["service", "explode"], ["service", "start", "extra"]]) {
            const h = fakeDeps();
            expect(await main(argv, h.deps)).toBe(64);
            expect(h.err[0]).toContain("install, uninstall, start, stop, restart, status");
        }
    });

    it.each([["install"], ["uninstall"], ["start"], ["stop"], ["restart"]])(
        "%s refuses without root, naming the sudo command",
        async (verb) => {
            const h = fakeDeps({ euid: 501 });
            expect(await main(["service", verb], h.deps)).toBe(1);
            expect(h.err).toEqual([`"backupkit service ${verb}" needs root. Run: sudo backupkit service ${verb}`]);
            expect(h.execCalls).toEqual([]);
        },
    );

    it("status does not require root", async () => {
        const h = fakeDeps({ euid: 501 });
        expect(await main(["service", "status"], h.deps)).toBe(0);
        expect(h.out[0]).toBe("Service: not installed (register it with: sudo backupkit service install)");
    });
});

describe("Linux lifecycle", () => {
    it("install over a running service says to restart it", async () => {
        const h = fakeDeps({
            files: installedFiles("linux"),
            execResults: [{ match: (_bin, args) => args[0] === "is-active", result: makeExecResult({ stdout: "active\n" }) }],
        });
        expect(await main(["service", "install"], h.deps)).toBe(0);
        expect(h.out.at(-1)).toContain("sudo backupkit service restart");
    });

    // Alpine, or a container. The unit was written, the error was "spawn systemctl ENOENT", and `uninstall` failed with it too. In
    // a WSL without systemd there is a `systemctl`, and it was "daemon-reload failed (exit 1)".
    it.each(["install", "start", "restart"])("%s without systemd changes nothing, and says what to use", async (verb) => {
        const files: Record<string, string> = verb === "install" ? {} : { [SYSTEMD_UNIT_PATH]: "old" };
        const h = fakeDeps({ systemd: false, files });
        expect(await main(["service", verb], h.deps)).toBe(1);
        expect(h.err).toEqual([
            expect.stringMatching(
                new RegExp(`^Error: this machine does not run systemd, so the service cannot be ${verb === "install" ? "installed" : "started"} here\\. Nothing was changed\\. .*\`backupkit start\`.*cron run \`backupkit run\`\\.$`),
            ),
        ]);
        expect([Object.fromEntries(h.fileMap), h.mkdirs, h.out, h.execCalls]).toEqual([files, [], [], []]);
    });

    // Version 2.5.0 left its unit file there, and every verb ended in "spawn systemctl ENOENT", `uninstall` as well.
    it.each([true, false])("a unit file that was left without systemd can be looked at and removed (systemctl: %s)", async (hasTool) => {
        const h = fakeDeps({ systemd: false, files: { [SYSTEMD_UNIT_PATH]: "old" } });
        if (!hasTool) {
            h.deps.execFn = async () => Promise.reject(new Error("spawn systemctl ENOENT"));
        }
        expect(await main(["service", "status"], h.deps)).toBe(0);
        expect(h.out[0]).toBe("Service: installed, but this machine does not run systemd, so nothing starts it");
        expect(await main(["service", "stop"], h.deps)).toBe(0);
        expect(h.out.at(-1)).toBe("Service is already stopped.");
        expect(await main(["service", "uninstall"], h.deps)).toBe(0);
        expect([h.out.at(-1), h.fileMap.has(SYSTEMD_UNIT_PATH), h.err]).toEqual(["Service uninstalled.", false, []]);
        // What enables it is a link, and that goes too where there is a tool for it.
        expect(h.execCalls.map((call) => call.args[0])).toEqual(hasTool ? ["disable", "daemon-reload"] : []);
    });

    it("a state that systemd does not name is shown as unknown", async () => {
        const h = fakeDeps({ files: installedFiles("linux") });
        await main(["service", "status"], h.deps);
        expect(h.out[0]).toBe("Service: unknown");
    });

    it("install writes the unit, reloads, enables, and points at service start", async () => {
        const h = fakeDeps();
        expect(await main(["service", "install"], h.deps)).toBe(0);
        const unit = h.fileMap.get(SYSTEMD_UNIT_PATH);
        expect(unit).toContain("Restart=on-failure");
        expect(unit).toContain('ExecStart="/usr/bin/node" "/opt/backupkit/dist/cli/main.js" "daemon" "--config" "/etc/backupkit/config.jsonc"');
        expect(h.execCalls.map((call) => [call.bin, ...call.args])).toEqual([
            ["systemctl", "daemon-reload"],
            ["systemctl", "enable", "backupkit"],
            ["systemctl", "is-active", "backupkit"],
        ]);
        expect(h.execCalls[0].options?.stdio).toBe("inherit");
        expect(h.out).toEqual(["Service installed. Start it with: sudo backupkit service start"]);
        expect(h.fileMap.has(NEWSYSLOG_CONF_PATH)).toBe(false);
        // No logging.file in the default fixture: only the stateDir, which is an
        // unprefixed ReadWritePaths member and so must exist before the unit
        // starts (systemd resolves that list before ExecStart).
        expect(h.mkdirs).toEqual([{ path: "/var/lib/backupkit", mode: 0o700 }]);
    });

    // Without both halves the daemon crash-loops: ProtectSystem=strict denies
    // the write, and the very first log line throws out of preflight.
    it("install grants and creates the logging.file directory", async () => {
        const config = makeConfig({
            configPath: "/etc/backupkit/config.jsonc",
            stateDir: "/var/lib/backupkit",
            targets: [makeTarget()],
        });
        config.logging = { level: "info", file: "/var/log/backupkit/backupkit.log" };
        const h = fakeDeps({ config });
        expect(await main(["service", "install"], h.deps)).toBe(0);
        expect(h.mkdirs).toEqual([
            { path: "/var/log/backupkit", mode: 0o750 },
            { path: "/var/lib/backupkit", mode: 0o700 },
        ]);
        expect(h.fileMap.get(SYSTEMD_UNIT_PATH)).toContain('"/var/log/backupkit"');
    });

    it("install is idempotent: a second install rewrites and reloads again", async () => {
        const h = fakeDeps({ files: { [SYSTEMD_UNIT_PATH]: "old" } });
        expect(await main(["service", "install"], h.deps)).toBe(0);
        expect(h.fileMap.get(SYSTEMD_UNIT_PATH)).toContain("[Unit]");
    });

    it.each([
        ["start", "inactive", ["systemctl", "start", "backupkit"], "Service started."],
        ["stop", "active", ["systemctl", "stop", "backupkit"], "Service stopped."],
        ["restart", "active", ["systemctl", "restart", "backupkit"], "Service restarted."],
    ])("%s drives systemctl and reports", async (verb, activeState, expectedArgv, message) => {
        const h = fakeDeps({
            files: installedFiles("linux"),
            execResults: [
                {
                    match: (bin, args) => bin === "systemctl" && args[0] === "is-active",
                    result: makeExecResult({ stdout: activeState + "\n", exitCode: activeState === "active" ? 0 : 3 }),
                },
            ],
        });
        expect(await main(["service", verb], h.deps)).toBe(0);
        expect(h.execCalls.map((call) => [call.bin, ...call.args])).toContainEqual(expectedArgv);
        expect(h.out).toEqual([message]);
    });

    it("start on a running unit and stop on a stopped one are idempotent successes", async () => {
        const running = fakeDeps({
            files: installedFiles("linux"),
            execResults: [{ match: (bin, args) => args[0] === "is-active", result: makeExecResult({ stdout: "active\n" }) }],
        });
        expect(await main(["service", "start"], running.deps)).toBe(0);
        // Also when the unit is the same: what is in the config beside that is not read again either.
        expect(running.out).toEqual(["Service is already running, as it was started before - to apply a change of the config: sudo backupkit service restart"]);
        expect(running.execCalls.map((call) => call.args[0])).not.toContain("start");

        const stopped = fakeDeps({
            files: installedFiles("linux"),
            execResults: [{ match: (bin, args) => args[0] === "is-active", result: makeExecResult({ stdout: "inactive\n", exitCode: 3 }) }],
        });
        expect(await main(["service", "stop"], stopped.deps)).toBe(0);
        expect(stopped.out).toEqual(["Service is already stopped."]);
    });

    // A daemon that ends with an error is started again after 15 s. In between it
    // is not "active", and `stop` left it to go on for ever.
    it.each(["activating", "deactivating", "reloading"])("stop and uninstall stop a unit that is %s", async (state) => {
        for (const verb of ["stop", "uninstall"]) {
            const h = fakeDeps({
                files: installedFiles("linux"),
                execResults: [{ match: (_bin, args) => args[0] === "is-active", result: makeExecResult({ stdout: `${state}\n`, exitCode: 3 }) }],
            });
            expect(await main(["service", verb], h.deps)).toBe(0);
            expect(h.execCalls.map((call) => call.args[0])).toContain("stop");
        }
    });

    it.each(["linux", "darwin"] as const)("uninstall keeps the unit of a daemon that does not stop (%s)", async (platform) => {
        const h = fakeDeps({
            platform,
            files: installedFiles(platform),
            execResults: [
                { match: (_bin, args) => args[0] === "is-active", result: makeExecResult({ stdout: "active\n" }) },
                { match: (_bin, args) => args[0] === "stop" || args[0] === "bootout", result: makeExecResult({ exitCode: 1, stderr: "no" }) },
            ],
        });
        expect(await main(["service", "uninstall"], h.deps)).toBe(1);
        expect(h.fileMap.has(platform === "linux" ? SYSTEMD_UNIT_PATH : LAUNCHD_PLIST_PATH)).toBe(true);
        expect(h.out).toEqual([]);
    });

    // The unit mirrors config-derived facts (ReadWritePaths above all), and
    // only `install` used to refresh it. Adding a target after install and
    // running the documented `service restart` left the daemon sandboxed away
    // from the new archive root: every run failed EROFS, blaming the filesystem
    // rather than the stale unit. Any verb that starts the daemon re-derives it.
    it.each([
        ["start", "inactive", 3],
        ["restart", "active", 0],
    ])("%s refreshes a unit that no longer matches the config", async (verb, activeState, activeExit) => {
        const config = defaultConfig();
        config.targets = [
            makeTarget(),
            makeTarget({ name: "db", destination: "/mnt/archive", dst: { kind: "local", path: "/mnt/archive" } }),
        ];
        const h = fakeDeps({
            config,
            // On disk: the unit as it was installed, BEFORE the "db" target existed.
            files: installedFiles("linux", defaultConfig()),
            execResults: [
                {
                    match: (bin, args) => bin === "systemctl" && args[0] === "is-active",
                    result: makeExecResult({ stdout: `${activeState}\n`, exitCode: activeExit }),
                },
            ],
        });
        expect(await main(["service", verb], h.deps)).toBe(0);
        expect(h.fileMap.get(SYSTEMD_UNIT_PATH)).toContain('"-/mnt/archive"');
        // "Already running" was all it said, and the service went on with the unit from before.
        expect(h.out).toEqual([
            "The service unit was not that of this config and this version - refreshed it.",
            verb === "restart" ? "Service restarted." : "Service started.",
        ]);
        expect(h.execCalls.map((call) => [call.bin, ...call.args])).toContainEqual(["systemctl", "daemon-reload"]);
    });

    it.each(["linux", "darwin"] as const)("start of a service that runs with an older unit says how to apply the new one (%s)", async (platform) => {
        const config = defaultConfig();
        config.targets = [makeTarget(), makeTarget({ name: "db", destination: "/mnt/archive", dst: { kind: "local", path: "/mnt/archive" } })];
        const h = fakeDeps({
            platform,
            config,
            files: { ...installedFiles(platform, defaultConfig()), ...(platform === "darwin" ? { "/Library/LaunchDaemons/com.daanvandenbergh.backupkit.plist": "an older version" } : {}) },
            execResults: [
                { match: (_bin, args) => args[0] === "is-active", result: makeExecResult({ stdout: "active\n" }) },
                { match: (_bin, args) => args[0] === "print", result: makeExecResult({ stdout: "\tpid = 71\n" }) },
            ],
        });
        expect(await main(["service", "start"], h.deps)).toBe(0);
        expect(h.out).toEqual([
            "The service unit was not that of this config and this version - refreshed it.",
            expect.stringMatching(/^Service is already running, as it was started before - to apply a change of the config: sudo .*backupkit.* service restart/),
        ]);
    });

    // The reload after an earlier change had failed: the file was right, and systemd went on with the unit from before it.
    it.each([["start", "started"], ["restart", "restarted"]])("%s with an up-to-date unit has no rewrite notice, and systemd reads it first", async (verb, said) => {
        const h = fakeDeps({ files: installedFiles("linux") });
        expect(await main(["service", verb], h.deps)).toBe(0);
        expect(h.out).toEqual([`Service ${said}.`]);
        expect(h.execCalls.map((call) => call.args[0]).filter((arg) => arg !== "is-active")).toEqual(["daemon-reload", verb]);
        const bad = fakeDeps({ files: installedFiles("linux"), execResults: [{ match: (_bin, args) => args[0] === "daemon-reload", result: makeExecResult({ exitCode: 1 }) }] });
        expect(await main(["service", verb], bad.deps)).toBe(1);
        expect([bad.execCalls.map((call) => call.args[0]), bad.err]).toEqual([["daemon-reload"], ["Error: systemctl daemon-reload failed (exit 1)."]]);
    });

    it.each([["start"], ["stop"], ["restart"]])("%s without an installed unit exits 1 naming service install", async (verb) => {
        const h = fakeDeps();
        expect(await main(["service", verb], h.deps)).toBe(1);
        expect(h.err).toEqual(["The backupkit service is not installed. Register it with: sudo backupkit service install"]);
        expect(h.execCalls).toEqual([]);
    });

    it("uninstall stops, disables, removes the unit, and reloads; a second uninstall is a no-op success", async () => {
        const h = fakeDeps({
            files: installedFiles("linux"),
            execResults: [{ match: (bin, args) => args[0] === "is-active", result: makeExecResult({ stdout: "active\n" }) }],
        });
        expect(await main(["service", "uninstall"], h.deps)).toBe(0);
        expect(h.fileMap.has(SYSTEMD_UNIT_PATH)).toBe(false);
        const argv = h.execCalls.map((call) => [call.bin, ...call.args]);
        expect(argv).toContainEqual(["systemctl", "stop", "backupkit"]);
        expect(argv).toContainEqual(["systemctl", "disable", "backupkit"]);
        expect(argv).toContainEqual(["systemctl", "daemon-reload"]);
        expect(h.out).toEqual(["Service uninstalled."]);

        const again = fakeDeps();
        expect(await main(["service", "uninstall"], again.deps)).toBe(0);
        expect(again.out).toEqual(["Service was not installed - nothing to remove."]);
        expect(again.execCalls).toEqual([]);
    });

    it("service status merges the unit header with the engine's rows", async () => {
        const h = fakeDeps({
            files: installedFiles("linux"),
            execResults: [
                { match: (bin, args) => args[0] === "is-active", result: makeExecResult({ stdout: "active\n" }) },
                { match: (bin, args) => args[0] === "show", result: makeExecResult({ stdout: "1234\n" }) },
            ],
        });
        h.engine.statusRows = [
            { target: "web", lastSnapshot: null, nextDueAt: null, lastResult: null, lastSuccessAt: null, consecutiveFailures: 0, due: false, overdue: false, lockHeld: false, lastError: null, lastErrorAt: null, lastWarning: null },
        ];
        expect(await main(["service", "status"], h.deps)).toBe(0);
        expect(h.out[0]).toBe("Service: running (pid 1234)");
        expect(h.out[1]).toContain("TARGET");
        expect(h.out[2]).toContain("web");
        // Somebody else sees their own history: "never", under a service that works.
        const user = fakeDeps({ euid: 501, files: installedFiles("linux") });
        user.engine.statusRows = h.engine.statusRows;
        expect(await main(["service", "status"], user.deps)).toBe(0);
        expect(user.out[1]).toBe(`This table is from ${defaultConfig().stateDir}. For what the service did, run: sudo backupkit service status`);
        const none = fakeDeps({ euid: 501 });
        expect(await main(["service", "status"], none.deps)).toBe(0);
        expect(none.out.join("\n")).not.toContain("This table is from");
    });
});

/**
 * `install` mkdirs CONFIG-CHOSEN paths as root (the logging.file directory, the
 * stateDir) and grants them to the unit's sandbox, but it never runs the
 * daemon's permission preflight - so nothing used to check who may rewrite that
 * config. `"logging.file": "/etc/cron.d/bk.log"` was enough to have root
 * `mkdir -p /etc/cron.d` and hand the daemon a write grant for it.
 *
 * Ownership and mode are real-filesystem facts (no seam in `CliDeps.files`),
 * so these cases use a real temp file. A config path that cannot be stat'ed -
 * every other test in this file - is skipped by design: `loadConfig` has
 * already read the real file by then.
 */
describe("install checks the config file's trust before acting on it", () => {
    let dir: string | null = null;

    afterEach(() => {
        if (dir !== null) {
            rmSync(dir, { recursive: true, force: true });
            dir = null;
        }
    });

    /** A real config file at `mode`, and a config whose logging.file targets /etc/cron.d. */
    function hostileConfig(mode: number): ResolvedConfig {
        dir = mkdtempSync(join(tmpdir(), "backupkit-trust-"));
        const file = join(dir, "config.jsonc");
        writeFileSync(file, "{}");
        chmodSync(file, mode);
        const config = makeConfig({ configPath: file, stateDir: "/var/lib/backupkit", targets: [makeTarget()] });
        config.logging = { level: "info", file: "/etc/cron.d/bk.log" };
        return config;
    }

    it("refuses a group/other-writable config with exit 2, before creating any directory", async () => {
        const h = fakeDeps({ config: hostileConfig(0o666) });
        expect(await main(["service", "install"], h.deps)).toBe(2);
        expect(h.err[0]).toContain("group/other-writable");
        expect(h.err[0]).toContain("chmod go-w");
        expect(h.mkdirs).toEqual([]);
        expect(h.fileMap.has(SYSTEMD_UNIT_PATH)).toBe(false);
    });

    // The path in the command broke at the space, and `chmod` said that there is no such file.
    it("quotes a path in the command to run when it needs that", async () => {
        const config = hostileConfig(0o600);
        const file = join(dirname(config.configPath), "R&D.jsonc");
        writeFileSync(file, "{}");
        chmodSync(file, 0o666);
        const h = fakeDeps({ config: { ...config, configPath: file } });
        expect(await main(["service", "install"], h.deps)).toBe(2);
        expect(h.err[0]).toContain(`run: chmod go-w '${file}'`);
    });

    it("says whose home a `~` in the config is", async () => {
        const h = fakeDeps({ config: { ...hostileConfig(0o600), homePaths: ["targets.web.source"] } });
        expect(await main(["service", "install"], h.deps)).toBe(0);
        expect(h.out[0]).toBe('Note: "~" in targets.web.source is root\'s own home for the service. Write the whole path if you mean another one.');
        const without = fakeDeps({ config: hostileConfig(0o600) });
        await main(["service", "install"], without.deps);
        expect(without.out).toHaveLength(1);
    });

    // It said "Service installed", and the daemon then refused that config.
    it("refuses a config in a folder where others can put another one in its place", async () => {
        const config = hostileConfig(0o600);
        const folder = dirname(config.configPath);
        chmodSync(folder, 0o777);
        const h = fakeDeps({ config });
        expect(await main(["service", "install"], h.deps)).toBe(2);
        expect(h.err[0]).toContain(`the folder of the config file, ${folder}, is group/other-writable (mode 777); run: chmod go-w ${folder}`);
        expect(h.mkdirs).toEqual([]);
    });

    it("refuses the same for a file that the config includes", async () => {
        const config = hostileConfig(0o600);
        const included = join(dirname(config.configPath), "base.jsonc");
        writeFileSync(included, "{}");
        chmodSync(included, 0o666);
        const h = fakeDeps({ config: { ...config, includedFiles: [included] } });
        expect(await main(["service", "install"], h.deps)).toBe(2);
        expect(h.err[0]).toContain(`config file ${included} is group/other-writable`);
        expect(h.fileMap.has(SYSTEMD_UNIT_PATH)).toBe(false);
    });

    it("root (euid 0) accepts a user-owned config and proceeds - ownership waived, mode still enforced", async () => {
        // Real 0600 config owned by the (non-root) test user, install runs as root.
        // Root can access it regardless of owner, so ownership is waived (security
        // invariant 8; matches the runtime path). Install must PROCEED, not fail
        // with "owned by uid". This locks the relaxation: a revert to "root must
        // own the config" turns this red. Do not delete it to make an audit pass.
        const h = fakeDeps({ config: hostileConfig(0o600) });
        expect(await main(["service", "install"], h.deps)).toBe(0);
        expect(h.err).toEqual([]);
        expect(h.fileMap.has(SYSTEMD_UNIT_PATH)).toBe(true);
    });

    it("refuses on start too - every verb that writes the unit runs the same check", async () => {
        const config = hostileConfig(0o666);
        const h = fakeDeps({ config, files: installedFiles("linux", config) });
        expect(await main(["service", "start"], h.deps)).toBe(2);
        expect(h.mkdirs).toEqual([]);
        expect(h.execCalls).toEqual([]);
    });
});

// Homebrew's `process.execPath` is /opt/homebrew/Cellar/node/<version>/bin/node.
// In the unit that is a daemon which does not start at the first reboot after
// `brew upgrade node` - and cannot log that.
describe("the node a service unit runs", () => {
    let root = "";

    /** A directory with a `node` in it: a file, or a link to `target`. */
    function nodeIn(dir: string, target?: string): string {
        const path = join(root, dir, "node");
        mkdirSync(join(root, dir), { recursive: true });
        if (target === undefined) {
            writeFileSync(path, dir);
        } else {
            symlinkSync(target, path);
        }
        return path;
    }

    beforeEach(() => {
        root = realpathSync(mkdtempSync(join(tmpdir(), "backupkit-node-")));
    });

    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    it("is the first lasting `node` on PATH that is the same binary, when its own path has a version in it", () => {
        const versioned = nodeIn("Cellar/node/26.1.0_1/bin");
        const other = nodeIn("usr/bin");
        const linked = nodeIn("homebrew/bin", versioned);
        nodeIn("later/bin", versioned);
        // Relative to wherever `install` ran, not there, another node, the versioned one itself.
        const path = [relative(process.cwd(), dirname(linked)), join(root, "nowhere"), dirname(other), dirname(versioned), dirname(linked), join(root, "later/bin")].join(":");
        expect(serviceNode(versioned, path)).toEqual({ bin: linked, lasting: true });
    });

    it("stays what it is when nothing lasting leads to it, and says so", () => {
        const versioned = nodeIn(".nvm/versions/node/v22.3.0/bin");
        // fnm's link is removed with the shell that made it.
        const shell = nodeIn("run/fnm_multishells/123_456/bin", versioned);
        for (const path of [undefined, "", dirname(versioned), dirname(shell)]) {
            expect(serviceNode(versioned, path)).toEqual({ bin: versioned, lasting: false });
        }
        // A binary that is gone already is the same as nothing on PATH.
        expect(serviceNode(join(root, "v1.2.3/bin/node"), join(root, "nowhere"))).toMatchObject({ lasting: false });
    });

    it("is left alone when its path has no version in it, whatever PATH says", () => {
        expect(serviceNode("/usr/bin/node", "/opt/homebrew/bin")).toEqual({ bin: "/usr/bin/node", lasting: true });
    });

    it.each(["darwin", "linux"])("%s: install writes the lasting path without a warning, and start does not change it back", async (platform) => {
        const versioned = nodeIn("Cellar/node/26.1.0/bin");
        const linked = nodeIn("homebrew/bin", versioned);
        const running = { match: (_bin: string, args: string[]) => args[0] === "print", result: makeExecResult({ stdout: "\tpid = 12\n" }) };
        const h = fakeDeps({ platform, env: { PATH: dirname(linked) }, execResults: [running] });
        h.deps.nodeBin = versioned;
        expect(await main(["service", "install"], h.deps)).toBe(0);
        const unit = platform === "darwin" ? LAUNCHD_PLIST_PATH : SYSTEMD_UNIT_PATH;
        expect(h.fileMap.get(unit)).toContain(linked);
        expect(h.fileMap.get(unit)).not.toContain(versioned);
        expect(h.err).toEqual([]);
        await main(["service", "start"], h.deps);
        expect(h.fileMap.get(unit)).toContain(linked);
        expect(h.out.join("\n")).not.toContain("refreshed the service unit");
    });

    it("install warns once when the unit has to run a versioned path", async () => {
        const versioned = nodeIn(".nvm/versions/node/v22.3.0/bin");
        const h = fakeDeps({ env: { PATH: dirname(versioned) } });
        h.deps.nodeBin = versioned;
        expect(await main(["service", "install"], h.deps)).toBe(0);
        expect(h.fileMap.get(SYSTEMD_UNIT_PATH)).toContain(versioned);
        expect(h.err).toHaveLength(1);
        expect(h.err[0]).toContain(`Warning: the service runs ${versioned}`);
        expect(h.err[0]).toContain("`sudo backupkit service install` again after every Node upgrade");
        await main(["service", "start"], h.deps);
        expect(h.err).toHaveLength(1);
    });
});

describe("macOS lifecycle", () => {
    /** launchctl print succeeds (job loaded) with the given stdout. */
    const loaded = (stdout = "state = running\n\tpid = 4321\n") => ({
        match: (bin: string, args: string[]) => bin === "launchctl" && args[0] === "print",
        result: makeExecResult({ stdout }),
    });

    /** launchctl print fails (job not loaded). */
    const notLoaded = () => ({
        match: (bin: string, args: string[]) => bin === "launchctl" && args[0] === "print",
        result: makeExecResult({ exitCode: 113, stderr: "Could not find service" }),
    });

    it("install writes the plist, removes the rotation rule of 2.5.0, and only asks launchctl whether it runs", async () => {
        const h = fakeDeps({ platform: "darwin", files: { [NEWSYSLOG_CONF_PATH]: "conf" }, execResults: [notLoaded()] });
        expect(await main(["service", "install"], h.deps)).toBe(0);
        expect(h.fileMap.get(LAUNCHD_PLIST_PATH)).toContain("<key>KeepAlive</key>");
        expect(h.fileMap.has(NEWSYSLOG_CONF_PATH)).toBe(false);
        expect(h.execCalls.map((call) => [call.bin, call.args[0]])).toEqual([["launchctl", "print"]]);
        expect(h.out).toEqual(["Service installed. Start it with: sudo backupkit service start"]);
    });

    // Who is told to run it with sudo runs just that, and it took another config.
    it.each([
        ["install", 501, 'needs root. Run: sudo backupkit service install --config x.jsonc'],
        ["restart", 501, 'needs root. Run: sudo backupkit service restart --config x.jsonc'],
        ["start", 0, "Register it with: sudo backupkit service install --config x.jsonc"],
        ["stop", 0, "Register it with: sudo backupkit service install --config x.jsonc"],
        ["restart", 0, "Register it with: sudo backupkit service install --config x.jsonc"],
    ])("%s --config repeats it when it cannot go on (user %i)", async (verb, euid, says) => {
        const h = fakeDeps({ platform: "darwin", euid });
        expect(await main(["service", verb, "--config", "x.jsonc"], h.deps)).toBe(1);
        expect(h.err.join("\n")).toContain(says);
        const bare = fakeDeps({ platform: "darwin", euid });
        await main(["service", verb], bare.deps);
        expect(bare.err.join("\n")).toContain(says.replace(" --config x.jsonc", ""));
    });

    it("status --config repeats it in the command it names", async () => {
        const none = fakeDeps({ platform: "darwin", execResults: [notLoaded()] });
        await main(["service", "status", "--config", "x.jsonc"], none.deps);
        expect(none.out[0]).toBe("Service: not installed (register it with: sudo backupkit service install --config x.jsonc)");
        const stopped = fakeDeps({ platform: "darwin", euid: 501, files: { [LAUNCHD_PLIST_PATH]: "p" }, execResults: [notLoaded()] });
        await main(["service", "status", "--config", "x.jsonc"], stopped.deps);
        expect(stopped.out[0]).toBe("Service: installed, not running (start it with: sudo backupkit service start --config x.jsonc)");
        expect(stopped.out[1]).toContain("run: sudo backupkit service status --config x.jsonc");
    });

    // The bare verb looks for a config of its own, and can switch the service to it.
    it("install --config repeats it in the next command", async () => {
        const h = fakeDeps({ platform: "darwin", execResults: [notLoaded()], config: { ...defaultConfig(), configPath: "/srv/x.jsonc" } });
        h.deps.nodeBin = "/gone/node/28.1.0/bin/node";
        await main(["service", "install", "--config", "x.jsonc"], h.deps);
        expect(h.out).toEqual(["Service installed. Start it with: sudo backupkit service start --config /srv/x.jsonc"]);
        expect(h.err).toEqual([expect.stringContaining("Run `sudo backupkit service install --config /srv/x.jsonc` again after every Node upgrade.")]);
    });

    // sudo does not pass the variable on, and a root service looks in /etc/backupkit by itself.
    it.each([
        ["/srv/x.jsonc", " --config /srv/x.jsonc"],
        ["/etc/backupkit/config.jsonc", ""],
        ["", ""],
    ])("a config from $BACKUPKIT_CONFIG=%s is named in the command to run", async (path, flag) => {
        const h = fakeDeps({ platform: "darwin", euid: 501, env: { BACKUPKIT_CONFIG: path } });
        await main(["service", "install"], h.deps);
        expect(h.err[0]).toMatch(new RegExp(`Run: sudo backupkit service install${flag}$`));
    });

    // Root does not look in the home of this user: the printed command found no config, or another one.
    it.each([
        ["/home/dan/.backupkit/config.jsonc", " --config /home/dan/.backupkit/config.jsonc"],
        ["/etc/backupkit/config.jsonc", ""],
    ])("a config that was found by itself, at %s", async (configPath, flag) => {
        const h = fakeDeps({ platform: "darwin", euid: 501, config: { ...defaultConfig(), configPath } });
        await main(["service", "install"], h.deps);
        expect(h.err[0]).toMatch(new RegExp(`Run: sudo backupkit service install${flag}$`));
        await main(["service", "status"], h.deps);
        expect(h.out[0]).toBe(`Service: not installed (register it with: sudo backupkit service install${flag})`);
    });

    it("no config at all, or one with a mistake, does not stop the advice", async () => {
        const h = fakeDeps({ platform: "darwin", euid: 501, loadFailure: new ConfigError("no config file found") });
        await main(["service", "install"], h.deps);
        expect(h.err[0]).toMatch(/Run: sudo backupkit service install$/);
    });

    // After an upgrade "start" answered "already running", and the old version went on.
    it("install over a running service says to restart it", async () => {
        const h = fakeDeps({ platform: "darwin", files: installedFiles("darwin") });
        expect(await main(["service", "install"], h.deps)).toBe(0);
        expect(h.out).toEqual([
            "Service installed. It is still running as it was started before - apply this with: sudo backupkit service restart",
        ]);
    });

    it("start bootstraps when not loaded and is idempotent when loaded", async () => {
        const cold = fakeDeps({ platform: "darwin", files: installedFiles("darwin"), execResults: [notLoaded()] });
        expect(await main(["service", "start"], cold.deps)).toBe(0);
        expect(cold.execCalls.map((call) => [call.bin, ...call.args])).toContainEqual([
            "launchctl",
            "bootstrap",
            "system",
            LAUNCHD_PLIST_PATH,
        ]);
        expect(cold.out).toEqual(["Service started."]);

        const warm = fakeDeps({ platform: "darwin", files: installedFiles("darwin"), execResults: [loaded()] });
        expect(await main(["service", "start"], warm.deps)).toBe(0);
        expect(warm.out).toEqual(["Service is already running, as it was started before - to apply a change of the config: sudo backupkit service restart"]);
    });

    // It ended well, by a `kill` or in Activity Monitor, and launchd does not start one again that does.
    it("start starts a job that is loaded without a process, and leaves one that runs", async () => {
        const { h, verbs } = launchd();
        expect(await main(["service", "start"], h.deps)).toBe(0);
        expect([verbs(), h.out]).toEqual([["bootout", "bootstrap"], ["Service started."]]);
        const stuck = launchd(0, 5);
        expect(await main(["service", "start"], stuck.h.deps)).toBe(1);
        expect([stuck.verbs(), stuck.h.out]).toEqual([["bootout"], []]);
        for (const says of ["\tstate = running\n", "\tstate = xpcproxy\n\tpid = 12\n"]) {
            const h = fakeDeps({ platform: "darwin", files: installedFiles("darwin"), execResults: [loaded(says)] });
            expect(await main(["service", "start"], h.deps)).toBe(0);
            expect([h.out, h.execCalls.length]).toEqual([["Service is already running, as it was started before - to apply a change of the config: sudo backupkit service restart"], 1]);
        }
    });

    /** A launchd that has the job loaded, and is done unloading it `slow` looks after the `bootout`. */
    function launchd(slow = 0, exitCode = 0) {
        const h = fakeDeps({ platform: "darwin", files: installedFiles("darwin") });
        let left = Infinity;
        h.deps.execFn = async (bin, args, options) => {
            h.execCalls.push({ bin, args: [...args], options });
            if (args[0] === "bootout") {
                left = exitCode === 0 || exitCode === 36 ? slow : Infinity;
                return makeExecResult({ exitCode, stderr: exitCode === 0 ? "" : `Boot-out failed: ${exitCode}` });
            }
            if (args[0] === "bootstrap") {
                return makeExecResult({ exitCode: left > 0 ? 5 : 0 });
            }
            left -= 1;
            return makeExecResult({ exitCode: left < 0 ? 113 : 0 });
        };
        const verbs = () => h.execCalls.map((call) => call.args[0]).filter((verb) => verb !== "print");
        return { h, verbs };
    }

    it("stop unloads the job", async () => {
        const { h } = launchd();
        expect(await main(["service", "stop"], h.deps)).toBe(0);
        expect(h.execCalls.map((call) => [call.bin, ...call.args])).toContainEqual([
            "launchctl",
            "bootout",
            "system/com.daanvandenbergh.backupkit",
        ]);
        expect(h.out).toEqual(["Service stopped."]);
    });

    // `kickstart -k` starts the plist launchd has in memory. After the advised
    // `install` and `restart` that was still the old one, with the old node path.
    it("restart always loads the plist again, also when it finds nothing changed", async () => {
        const { h, verbs } = launchd();
        expect(await main(["service", "restart"], h.deps)).toBe(0);
        expect(verbs()).toEqual(["bootout", "bootstrap"]);
        expect(h.out).toEqual(["Service restarted."]);
    });

    // launchctl answers "in progress" while the daemon ends a transfer. Taken
    // for an error, it left the service unloaded.
    it.each([0, 36])("restart waits until the old daemon is gone (bootout exits %i)", async (exitCode) => {
        const { h, verbs } = launchd(2, exitCode);
        expect(await main(["service", "restart"], h.deps)).toBe(0);
        expect(verbs()).toEqual(["bootout", "bootstrap"]);
        expect(h.err).toEqual([]);
    });

    it("restart says that the service is stopped when launchd does not load it again", async () => {
        const { h } = launchd();
        const { execFn } = h.deps;
        h.deps.execFn = async (bin, args, options) => (args[0] === "bootstrap" ? makeExecResult({ exitCode: 5 }) : execFn(bin, args, options));
        expect(await main(["service", "restart"], h.deps)).toBe(1);
        expect([h.out, h.err]).toEqual([
            [],
            [expect.stringContaining("bootstrap"), "The service is STOPPED now, so nothing is backed up. Start it with: sudo backupkit service start"],
        ]);
    });

    it.each(["stop", "restart"])("%s: a bootout that is refused fails at once", async (verb) => {
        const { h, verbs } = launchd(0, 1);
        expect(await main(["service", verb], h.deps)).toBe(1);
        expect(verbs()).toEqual(["bootout"]);
        expect(h.err).toEqual(["Error: launchctl bootout failed (exit 1): Boot-out failed: 1"]);
    });

    it("uninstall removes the plist and the rotation rule of 2.5.0", async () => {
        const h = fakeDeps({
            platform: "darwin",
            files: { [LAUNCHD_PLIST_PATH]: "plist", [NEWSYSLOG_CONF_PATH]: "conf" },
            execResults: [notLoaded()],
        });
        expect(await main(["service", "uninstall"], h.deps)).toBe(0);
        expect(h.fileMap.has(LAUNCHD_PLIST_PATH)).toBe(false);
        expect(h.fileMap.has(NEWSYSLOG_CONF_PATH)).toBe(false);
    });

    it("status parses the launchd pid", async () => {
        const h = fakeDeps({ platform: "darwin", files: installedFiles("darwin"), execResults: [loaded()] });
        expect(await main(["service", "status"], h.deps)).toBe(0);
        expect(h.out[0]).toBe("Service: running (pid 4321)");
    });
});
