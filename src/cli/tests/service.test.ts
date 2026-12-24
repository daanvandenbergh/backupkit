/**
 * Lifecycle-verb tables against fake systemctl/launchctl (no real process is
 * ever spawned; the fake exec records argv): root refusal, install writing
 * the unit + reload/enable, idempotent start/stop messages, not-installed
 * exit 1 naming `service install`, macOS bootstrap/bootout/kickstart forms
 * and newsyslog handling, and `service status` merging the unit header with
 * the engine's rows.
 */

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { ResolvedConfig } from "../../config/types.js";
import { main } from "../main.js";
import {
    hasAliasRemote,
    LAUNCHD_PLIST_PATH,
    launchdPlist,
    NEWSYSLOG_CONF,
    NEWSYSLOG_CONF_PATH,
    readWritePathsOf,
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
        return { [LAUNCHD_PLIST_PATH]: launchdPlist(base), [NEWSYSLOG_CONF_PATH]: NEWSYSLOG_CONF };
    }
    return {
        [SYSTEMD_UNIT_PATH]: systemdUnit({
            ...base,
            readWritePaths: readWritePathsOf(config),
            aliasRemote: hasAliasRemote(config),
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
    it("install writes the unit, reloads, enables, and points at service start", async () => {
        const h = fakeDeps();
        expect(await main(["service", "install"], h.deps)).toBe(0);
        const unit = h.fileMap.get(SYSTEMD_UNIT_PATH);
        expect(unit).toContain("Restart=on-failure");
        expect(unit).toContain('ExecStart="/usr/bin/node" "/opt/backupkit/dist/cli/main.js" "daemon" "--config" "/etc/backupkit/config.jsonc"');
        expect(h.execCalls.map((call) => [call.bin, ...call.args])).toEqual([
            ["systemctl", "daemon-reload"],
            ["systemctl", "enable", "backupkit"],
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
        expect(running.out).toEqual(["Service is already running."]);
        expect(running.execCalls.map((call) => call.args[0])).not.toContain("start");

        const stopped = fakeDeps({
            files: installedFiles("linux"),
            execResults: [{ match: (bin, args) => args[0] === "is-active", result: makeExecResult({ stdout: "inactive\n", exitCode: 3 }) }],
        });
        expect(await main(["service", "stop"], stopped.deps)).toBe(0);
        expect(stopped.out).toEqual(["Service is already stopped."]);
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
        expect(h.out).toContain("Config changed since install - refreshed the service unit.");
        expect(h.execCalls.map((call) => [call.bin, ...call.args])).toContainEqual(["systemctl", "daemon-reload"]);
    });

    it("an up-to-date unit is left alone: no rewrite notice, no daemon-reload", async () => {
        const h = fakeDeps({
            files: installedFiles("linux"),
            execResults: [
                {
                    match: (bin, args) => bin === "systemctl" && args[0] === "is-active",
                    result: makeExecResult({ stdout: "inactive\n", exitCode: 3 }),
                },
            ],
        });
        expect(await main(["service", "start"], h.deps)).toBe(0);
        expect(h.out).toEqual(["Service started."]);
        expect(h.execCalls.map((call) => call.args[0])).not.toContain("daemon-reload");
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
            { target: "web", lastSnapshot: null, nextDueAt: null, lastResult: null, lastSuccessAt: null, consecutiveFailures: 0, overdue: false, lockHeld: false, lastError: null, lastErrorAt: null },
        ];
        expect(await main(["service", "status"], h.deps)).toBe(0);
        expect(h.out[0]).toBe("Service: running (pid 1234)");
        expect(h.out[1]).toContain("TARGET");
        expect(h.out[2]).toContain("web");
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

    it("install writes the plist and newsyslog conf and does not touch launchctl", async () => {
        const h = fakeDeps({ platform: "darwin" });
        expect(await main(["service", "install"], h.deps)).toBe(0);
        expect(h.fileMap.get(LAUNCHD_PLIST_PATH)).toContain("<key>KeepAlive</key>");
        expect(h.fileMap.get(NEWSYSLOG_CONF_PATH)).toBe("/var/log/backupkit/*.log  root:wheel  640  5  10240  *  J\n");
        expect(h.execCalls).toEqual([]);
        expect(h.out).toEqual(["Service installed. Start it with: sudo backupkit service start"]);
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
        expect(warm.out).toEqual(["Service is already running."]);
    });

    it("stop boots out and restart kickstarts", async () => {
        const stop = fakeDeps({ platform: "darwin", files: installedFiles("darwin"), execResults: [loaded()] });
        expect(await main(["service", "stop"], stop.deps)).toBe(0);
        expect(stop.execCalls.map((call) => [call.bin, ...call.args])).toContainEqual([
            "launchctl",
            "bootout",
            "system/com.daanvandenbergh.backupkit",
        ]);

        const restart = fakeDeps({ platform: "darwin", files: installedFiles("darwin"), execResults: [loaded()] });
        expect(await main(["service", "restart"], restart.deps)).toBe(0);
        expect(restart.execCalls.map((call) => [call.bin, ...call.args])).toContainEqual([
            "launchctl",
            "kickstart",
            "-k",
            "system/com.daanvandenbergh.backupkit",
        ]);
    });

    it("uninstall removes the plist and the newsyslog conf", async () => {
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
