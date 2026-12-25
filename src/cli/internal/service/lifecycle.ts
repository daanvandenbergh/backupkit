/**
 * The `backupkit service` lifecycle verbs (spec sections 6 and 7):
 * install | uninstall | start | stop | restart | status, driving systemctl on
 * Linux and launchctl on macOS through exec/ (argv arrays, no shell; action
 * verbs use inherited stdio and no timeout - the documented passthrough
 * exception). Every verb is idempotent and every "cannot" message names the
 * exact next command. install/uninstall/start/stop/restart require root.
 */

import { statSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout } from "node:timers/promises";

import type { ResolvedConfig } from "../../../config/types.js";
import { ConfigError } from "../../../shared/errors.js";
import { sanitize } from "../../../shared/sanitize.js";
import type { CliDeps } from "../context.js";
import { pasteable } from "../../../ssh/internal/quote.js";
import { givenConfigFlag, parseFlags, UsageError } from "../context.js";
import { COMMAND_HELP } from "../help.js";
import { readStatus } from "../commands/status.js";
import {
    hasAliasRemote,
    LAUNCHD_LABEL,
    LAUNCHD_PLIST_PATH,
    launchdPlist,
    logDirOf,
    MACOS_LOG_DIR,
    NEWSYSLOG_CONF_PATH,
    readWritePathsOf,
    serviceNode,
    SYSTEMD_UNIT_PATH,
    systemdUnit,
} from "./units.js";

/** The valid lifecycle verbs, in help order. */
const VERBS = ["install", "uninstall", "start", "stop", "restart", "status"] as const;

/** One lifecycle verb. */
type Verb = (typeof VERBS)[number];

/** The command for a verb, with the config that this one was given. */
function commandFor(verb: Verb, configArg: string | undefined, deps: CliDeps): string {
    return `sudo backupkit service ${verb}${givenConfigFlag(configArg, deps)}`;
}

/** The message printed when a lifecycle verb finds no installed unit. */
const notInstalled = (configArg: string | undefined, deps: CliDeps): string =>
    `The backupkit service is not installed. Register it with: ${commandFor("install", configArg, deps)}`;

/** The installed unit-definition path for the current platform. */
function unitPath(deps: CliDeps): string {
    return deps.platform === "darwin" ? LAUNCHD_PLIST_PATH : SYSTEMD_UNIT_PATH;
}

/** True when the unit definition file is installed. */
function isInstalled(deps: CliDeps): boolean {
    return deps.files.exists(unitPath(deps));
}

/** There while systemd is what runs this machine, see sd_booted(3). In WSL or a container there can be a `systemctl` without it. */
const SYSTEMD_BOOTED = "/run/systemd/system";

/** Whether nothing on this machine can start a systemd unit (Linux). */
const lacksSystemd = (deps: CliDeps): boolean => deps.platform !== "darwin" && !deps.files.exists(SYSTEMD_BOOTED);

/** Say that there is no systemd, so that the service cannot be `what`. The exit code of the verb. */
function refuseWithoutSystemd(deps: CliDeps, what: string): number {
    deps.stderr(
        `Error: this machine does not run systemd, so the service cannot be ${what} here. Nothing was changed. ` +
            "Let what starts programs on this machine run `backupkit start`, or let cron run `backupkit run`.",
    );
    return 1;
}

/** What systemd calls the state of the unit, or "" when there is no systemd: a unit file can be left there (Linux). */
async function systemdState(deps: CliDeps): Promise<string> {
    return lacksSystemd(deps) ? "" : (await deps.execFn("systemctl", ["is-active", "backupkit"])).stdout.trim();
}

/**
 * True when there is nothing for `systemctl stop` to do. Not the opposite of
 * "active": a daemon that ends with an error is "activating" for the 15 s
 * until systemd starts it again. Taken for stopped, it went on doing so.
 */
async function systemdStopped(deps: CliDeps): Promise<boolean> {
    return ["", "inactive", "failed", "unknown"].includes(await systemdState(deps));
}

/** True when the launchd job is currently loaded (macOS). */
async function launchdLoaded(deps: CliDeps): Promise<boolean> {
    const result = await deps.execFn("launchctl", ["print", `system/${LAUNCHD_LABEL}`]);
    return result.exitCode === 0;
}

/** How often `bootout` looks whether the job is gone, and how many times: longer than the plist's `ExitTimeOut`. */
const BOOTOUT_LOOK_MS = 500;
const BOOTOUT_LOOKS = 120;

/**
 * Unload the launchd job and wait until it is gone. `launchctl bootout` can
 * return - with exit 36, "in progress" - while the daemon is still ending a
 * transfer, and a `bootstrap` at that moment fails: `restart` then left the
 * service unloaded. launchd kills a daemon that takes longer than `ExitTimeOut`.
 */
async function bootout(deps: CliDeps): Promise<number> {
    const result = await deps.execFn("launchctl", ["bootout", `system/${LAUNCHD_LABEL}`]);
    const looks = result.exitCode === 0 || result.exitCode === 36 ? BOOTOUT_LOOKS : 0;
    for (let look = 0; await launchdLoaded(deps); look += 1) {
        if (look >= looks) {
            deps.stderr(`Error: launchctl bootout failed (exit ${result.exitCode ?? "signal"}): ${sanitize(result.stderr.trim()) || "the service is still loaded"}`);
            return 1;
        }
        await setTimeout(BOOTOUT_LOOK_MS);
    }
    return 0;
}

/** Run one OS-tool action with inherited stdio and no timeout; non-zero exit fails the verb. */
async function action(deps: CliDeps, bin: string, args: string[]): Promise<number> {
    const result = await deps.execFn(bin, args, { stdio: "inherit" });
    if (result.exitCode !== 0) {
        deps.stderr(`Error: ${bin} ${args.join(" ")} failed (exit ${result.exitCode ?? "signal"}).`);
        return 1;
    }
    return 0;
}

/**
 * Refuse to act on a config file that is not trustworthy. This is the
 * config-file row of the permission matrix, checked here because the lifecycle
 * verbs run as root over CONFIG-CHOSEN paths (they `mkdir` the `logging.file`
 * dir and stateDir and grant them to the unit sandbox) without running the
 * daemon's full preflight. Without it, anyone who can WRITE the config picks a
 * directory root creates (`"logging.file": "/etc/cron.d/bk.log"`).
 *
 * TWO checks, and they are NOT the same:
 *  - MODE (group/other-writable): ALWAYS enforced. This is the real boundary -
 *    it stops OTHER local users from tampering with the config a root service
 *    reads. Never relax it.
 *  - OWNERSHIP: waived when we run as ROOT (euid 0), exactly like
 *    `ownershipOk` in ssh/permissions.ts and security invariant 8. Root can
 *    already read/write/chown any file, so demanding the config be chown'd to
 *    root adds nothing - it only forces operators to `chown root` a config they
 *    deliberately keep under their own home, and it would be INCONSISTENT with
 *    the runtime path, where a root `run`/`daemon` already reads that same
 *    user-owned config. The owner (the operator who pointed a root service at
 *    their own file) is trusted by that choice; the mode check still blocks
 *    everyone else. A NON-root install still requires euid-or-root ownership.
 *
 * DO NOT re-add a "root must own the config" rule here. It is friction, not
 * protection (root already has full access), it contradicts the runtime
 * permission model, and it is locked by a test ("root (euid 0) accepts a
 * user-owned config" in the lifecycle suite). If an audit flags this, the audit
 * is out of date - see invariant 8.
 *
 * The FOLDER it lies in is checked as well, as the daemon does: whoever may
 * write there can put another file in its place, whatever the mode of this one.
 *
 * A path that cannot be stat'ed is nothing to check: `loadConfig` has already
 * READ this exact file microseconds earlier (a failure there is a ConfigError),
 * so in production the file is always there.
 */
function assertConfigTrusted(deps: CliDeps, configPath: string): void {
    assertTrusted(deps, configPath, `config file ${configPath}`, configPath);
    assertTrusted(deps, dirname(configPath), `the folder of the config file, ${dirname(configPath)},`, configPath);
}

/** The two checks of `assertConfigTrusted` for one `path`, that a message calls `what`. */
function assertTrusted(deps: CliDeps, path: string, what: string, configPath: string): void {
    let uid: number;
    let mode: number;
    try {
        const info = statSync(path);
        uid = info.uid;
        mode = info.mode;
    } catch {
        return;
    }
    if ((mode & 0o022) !== 0) {
        throw new ConfigError(
            `${what} is group/other-writable (mode ${(mode & 0o777).toString(8).padStart(3, "0")}); run: chmod go-w ${pasteable(path)}`,
            { file: configPath },
        );
    }
    // Ownership waived for root (euid 0); mode check above still ran. See docblock.
    if (deps.euid !== null && deps.euid !== 0 && uid !== deps.euid && uid !== 0) {
        throw new ConfigError(
            `${what} is owned by uid ${uid}, not uid ${deps.euid} or root; run: chown root ${pasteable(path)}`,
            { file: configPath },
        );
    }
}

/**
 * Write every file the unit definition consists of, from the CURRENT config,
 * and report whether that changed anything on disk.
 *
 * The unit is a mirror of config-derived facts - `ReadWritePaths` (every local
 * destination root, the stateDir, the config dir, the logging.file dir) and the
 * alias `ReadOnlyPaths` grant. `ProtectSystem=strict` turns a stale mirror into
 * a hard failure rather than a hardening gap: a destination added after install
 * is read-only to the daemon, so its every run fails with EROFS and points at
 * the filesystem instead of at the stale unit. Every lifecycle verb that starts
 * the daemon therefore re-derives this first - see `syncUnits`.
 */
function writeUnits(deps: CliDeps, config: ResolvedConfig): boolean {
    // Every directory below is a CONFIG-CHOSEN path this process creates as
    // root, so the config file's trust is checked before any of them.
    [config.configPath, ...config.includedFiles].forEach((path) => assertConfigTrusted(deps, path));
    // A configured logging.file needs its directory to exist before the daemon
    // writes its first line - on Linux it is also a ReadWritePaths member.
    const logDir = logDirOf(config);
    if (logDir !== null) {
        deps.files.mkdir(logDir, 0o750);
    }
    // The stateDir is an UNPREFIXED ReadWritePaths member, and systemd resolves
    // that list before ExecStart: it has to exist by the time the unit starts,
    // or namespace setup fails fatally instead of the daemon creating it.
    deps.files.mkdir(config.stateDir, 0o700);
    const nodeBin = serviceNode(deps.nodeBin, deps.env.PATH).bin;
    const [path, content] =
        deps.platform === "darwin"
            ? [LAUNCHD_PLIST_PATH, launchdPlist({ nodeBin, cliPath: deps.cliPath, configPath: config.configPath })]
            : [
                  SYSTEMD_UNIT_PATH,
                  systemdUnit({
                      nodeBin,
                      cliPath: deps.cliPath,
                      configPath: config.configPath,
                      readWritePaths: readWritePathsOf(config),
                      aliasRemote: hasAliasRemote(config),
                      makesDevices: config.targets.some((target) => target.rsync.preserveDevices),
                  }),
              ];
    if (deps.platform === "darwin") {
        deps.files.mkdir(MACOS_LOG_DIR, 0o750);
        deps.files.remove(NEWSYSLOG_CONF_PATH);
    }
    const changed = !deps.files.exists(path) || deps.files.read(path) !== content;
    deps.files.write(path, content, 0o644);
    return changed;
}

/**
 * Re-derive the installed unit from the current config before starting the
 * daemon, so a config change since `install` cannot leave the daemon running
 * under a unit that denies it its own archive roots or log file. Returns the
 * platform reload's exit code, and what to say of a service that already runs: nothing of this reaches it.
 * systemd is told every time: when it was not, or that failed, after an earlier change, the file is right and systemd
 * still has the old unit.
 */
async function syncUnits(deps: CliDeps, configArg: string | undefined): Promise<{ code: number; running: string }> {
    const { config } = deps.loadContext(configArg);
    const changed = writeUnits(deps, config);
    if (changed) {
        deps.stdout("The service unit was not that of this config and this version - refreshed it.");
    }
    return {
        code: deps.platform === "darwin" ? 0 : await action(deps, "systemctl", ["daemon-reload"]),
        // Also when the unit is the same: most of the config is not in it, and the service goes on with the one that it has read.
        running: `Service is already running, as it was started before - to apply a change of the config: ${commandFor("restart", config.configPath, deps)}`,
    };
}

/** Write the unit definition (+ enable on systemd). Idempotent: rewrite + reload. */
async function install(deps: CliDeps, configArg?: string): Promise<number> {
    const { config } = deps.loadContext(configArg);
    // Before anything is written: the unit stayed, and `uninstall` failed like this did.
    if (lacksSystemd(deps)) {
        return refuseWithoutSystemd(deps, "installed");
    }
    writeUnits(deps, config);
    if (deps.platform !== "darwin") {
        for (const args of [["daemon-reload"], ["enable", "backupkit"]]) {
            const code = await action(deps, "systemctl", args);
            if (code !== 0) {
                return code;
            }
        }
    }
    if (!serviceNode(deps.nodeBin, deps.env.PATH).lasting) {
        deps.stderr(
            `Warning: the service runs ${deps.nodeBin}, a path that goes away when Node is upgraded, and backups would then stop at the next reboot. ` +
                `Run \`${commandFor("install", config.configPath, deps)}\` again after every Node upgrade.`,
        );
    }
    if (config.homePaths.length > 0) {
        deps.stdout(`Note: "~" in ${config.homePaths.join(", ")} is root's own home for the service. Write the whole path if you mean another one.`);
    }
    const running = deps.platform === "darwin" ? await launchdLoaded(deps) : !(await systemdStopped(deps));
    deps.stdout(
        running
            ? `Service installed. It is still running as it was started before - apply this with: ${commandFor("restart", config.configPath, deps)}`
            : `Service installed. Start it with: ${commandFor("start", config.configPath, deps)}`,
    );
    return 0;
}

/** Stop the unit if running, then remove everything install wrote. Idempotent. A unit that will not stop keeps its files. */
async function uninstall(deps: CliDeps): Promise<number> {
    if (!isInstalled(deps)) {
        deps.stdout("Service was not installed - nothing to remove.");
        return 0;
    }
    if (deps.platform === "darwin") {
        const code = (await launchdLoaded(deps)) ? await bootout(deps) : 0;
        if (code !== 0) {
            return code;
        }
        deps.files.remove(LAUNCHD_PLIST_PATH);
        deps.files.remove(NEWSYSLOG_CONF_PATH);
    } else {
        const code = (await systemdStopped(deps)) ? 0 : await action(deps, "systemctl", ["stop", "backupkit"]);
        if (code !== 0) {
            return code;
        }
        // Without a `systemctl` there is only the file: an older version wrote it before it failed.
        await deps.execFn("systemctl", ["disable", "backupkit"]).catch(() => undefined);
        deps.files.remove(SYSTEMD_UNIT_PATH);
        await deps.execFn("systemctl", ["daemon-reload"]).catch(() => undefined);
    }
    deps.stdout("Service uninstalled.");
    return 0;
}

/**
 * Start the installed unit; "already running" is a success. The unit is re-derived from the config first.
 *
 * launchd can have the job loaded without a process: it does not start one again that has ended well, as after a `kill`.
 * That was "already running" as well, and nothing was backed up until the next reboot.
 */
async function start(deps: CliDeps, configArg?: string): Promise<number> {
    if (!isInstalled(deps)) {
        deps.stderr(notInstalled(configArg, deps));
        return 1;
    }
    if (lacksSystemd(deps)) {
        return refuseWithoutSystemd(deps, "started");
    }
    const synced = await syncUnits(deps, configArg);
    if (synced.code !== 0) {
        return synced.code;
    }
    if (deps.platform === "darwin") {
        const job = await deps.execFn("launchctl", ["print", `system/${LAUNCHD_LABEL}`]);
        if (/^\s*(pid = [0-9]|state = running)/m.test(job.stdout)) {
            deps.stdout(synced.running);
            return 0;
        }
        const out = job.exitCode === 0 ? await bootout(deps) : 0;
        if (out !== 0) {
            return out;
        }
        const code = await action(deps, "launchctl", ["bootstrap", "system", LAUNCHD_PLIST_PATH]);
        if (code === 0) {
            deps.stdout("Service started.");
        }
        return code;
    }
    if ((await systemdState(deps)) === "active") {
        deps.stdout(synced.running);
        return 0;
    }
    const code = await action(deps, "systemctl", ["start", "backupkit"]);
    if (code === 0) {
        deps.stdout("Service started.");
    }
    return code;
}

/** Stop the installed unit; "already stopped" is a success. */
async function stop(deps: CliDeps, configArg?: string): Promise<number> {
    if (!isInstalled(deps)) {
        deps.stderr(notInstalled(configArg, deps));
        return 1;
    }
    if (deps.platform === "darwin") {
        if (!(await launchdLoaded(deps))) {
            deps.stdout("Service is already stopped.");
            return 0;
        }
        const code = await bootout(deps);
        if (code === 0) {
            deps.stdout("Service stopped.");
        }
        return code;
    }
    if (await systemdStopped(deps)) {
        deps.stdout("Service is already stopped.");
        return 0;
    }
    const code = await action(deps, "systemctl", ["stop", "backupkit"]);
    if (code === 0) {
        deps.stdout("Service stopped.");
    }
    return code;
}

/**
 * Restart the installed unit (a stopped macOS job is simply started). The unit
 * is re-derived from the config first. On macOS it is always unloaded and loaded
 * again: launchd caches the plist it bootstrapped, and `kickstart -k` starts that
 * one - also when it was `service install` that wrote a new one, so nobody here
 * can tell whether it changed.
 */
async function restart(deps: CliDeps, configArg?: string): Promise<number> {
    if (!isInstalled(deps)) {
        deps.stderr(notInstalled(configArg, deps));
        return 1;
    }
    if (lacksSystemd(deps)) {
        return refuseWithoutSystemd(deps, "started");
    }
    const synced = await syncUnits(deps, configArg);
    if (synced.code !== 0) {
        return synced.code;
    }
    if (deps.platform === "darwin") {
        if (!(await launchdLoaded(deps))) {
            return start(deps, configArg);
        }
        const out = await bootout(deps);
        if (out !== 0) {
            return out;
        }
        const code = await action(deps, "launchctl", ["bootstrap", "system", LAUNCHD_PLIST_PATH]);
        if (code === 0) {
            deps.stdout("Service restarted.");
        } else {
            deps.stderr(`The service is STOPPED now, so nothing is backed up. Start it with: ${commandFor("start", configArg, deps)}`);
        }
        return code;
    }
    const code = await action(deps, "systemctl", ["restart", "backupkit"]);
    if (code === 0) {
        deps.stdout("Service restarted.");
    }
    return code;
}

/**
 * The `Service: ...` header line describing the unit state. Never errors on an
 * absent unit. systemd's two everyday words are translated for somebody who did
 * not ask for a systemd lesson - `active` is "running", `inactive` is "installed,
 * not running" plus the command that fixes it - while every other state it can
 * report (`failed`, `activating`, `unknown`, ...) already reads as plain English
 * and is passed through untouched.
 */
async function statusHeader(deps: CliDeps, configArg: string | undefined): Promise<string> {
    const stopped = `Service: installed, not running (start it with: ${commandFor("start", configArg, deps)})`;
    if (!isInstalled(deps)) {
        return `Service: not installed (register it with: ${commandFor("install", configArg, deps)})`;
    }
    if (deps.platform === "darwin") {
        const result = await deps.execFn("launchctl", ["print", `system/${LAUNCHD_LABEL}`]);
        if (result.exitCode !== 0) {
            return stopped;
        }
        const pid = /pid = ([0-9]+)/.exec(result.stdout)?.[1];
        // Loaded but no pid: launchd holds the job and will run it, but nothing
        // is running this second. "loaded" alone is launchd's word and tells a
        // user nothing about whether their backups are happening.
        return pid === undefined
            ? "Service: loaded, no process running right now (backupkit logs shows why)"
            : `Service: running (pid ${pid})`;
    }
    if (lacksSystemd(deps)) {
        return "Service: installed, but this machine does not run systemd, so nothing starts it";
    }
    const raw = (await systemdState(deps)) || "unknown";
    if (raw !== "active") {
        return raw === "inactive" ? stopped : `Service: ${raw}`;
    }
    const show = await deps.execFn("systemctl", ["show", "backupkit", "--property=MainPID", "--value"]);
    const pid = show.stdout.trim();
    return /^[0-9]+$/.test(pid) && pid !== "0" ? `Service: running (pid ${pid})` : "Service: running";
}

/** Unit-state header merged with the engine's per-target status table. */
async function status(deps: CliDeps, configArg?: string): Promise<number> {
    deps.stdout(await statusHeader(deps, configArg));
    const { config, engine } = deps.loadContext(configArg);
    if (deps.euid !== 0 && isInstalled(deps)) {
        // The table goes by one user's run history, and the service has root's.
        deps.stdout(`This table is from ${config.stateDir}. For what the service did, run: ${commandFor("status", configArg, deps)}`);
    }
    const { lines, code } = await readStatus(engine, undefined, deps);
    lines.forEach((line) => deps.stdout(line));
    return code;
}

/** The `backupkit service <verb>` command entry. */
export async function serviceCommand(argv: string[], deps: CliDeps): Promise<number> {
    const { values, positionals } = parseFlags(argv, { config: { type: "string" } }, true);
    if (values.help === true) {
        deps.stdout(COMMAND_HELP.service);
        return 0;
    }
    const verb = positionals[0] as Verb | undefined;
    if (verb === undefined || !VERBS.includes(verb) || positionals.length > 1) {
        throw new UsageError(`service needs one verb: ${VERBS.join(", ")}`);
    }
    const configArg = values.config as string | undefined;
    if (verb !== "status" && deps.euid !== 0) {
        deps.stderr(`"backupkit service ${verb}" needs root. Run: ${commandFor(verb, configArg, deps)}`);
        return 1;
    }
    switch (verb) {
        case "install":
            return install(deps, configArg);
        case "uninstall":
            return uninstall(deps);
        case "start":
            return start(deps, configArg);
        case "stop":
            return stop(deps, configArg);
        case "restart":
            return restart(deps, configArg);
        case "status":
            return status(deps, configArg);
    }
}
