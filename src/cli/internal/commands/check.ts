/**
 * The `backupkit check` command: print the engine's readiness report - local
 * binary versions, per-remote reachability + rsync version, `ssh -G` alias
 * resolution, the push-jail `authorized_keys` lines (informational - the jail
 * is recommended but optional, and whether a key is really in it is not probed) with the backupkit-remote
 * install instruction, a note per jail-disabled push target, and every
 * collected error. TOFU pinning and passphrase
 * prompts happen inside `Backupkit.check()` when a TTY is present (the engine
 * reads the real TTY by default - the CLI adds nothing). Exit 1 on any probe
 * failure; a config error exits 2 via the shared error mapping.
 *
 * The closing lines offer BOTH ways to schedule - `backupkit start` in this
 * session and a root service - because a config with a passphrase-protected key
 * can only ever have the first, and every command it prints carries
 * `--config <path>` unless the checked config is the one that a root service
 * finds on its own. A suggestion that loads a DIFFERENT config than the
 * one just validated is worse than no suggestion.
 */

import { homedir, userInfo } from "node:os";

import { remoteCheckError } from "../../../engine/backupkit.js";
import type { CheckReport, RemoteCheck } from "../../../engine/types.js";
import type { CliDeps } from "../context.js";
import { configFlag, count, parseFlags } from "../context.js";
import { COMMAND_HELP } from "../help.js";

/** The `backupkit check` command entry. */
export async function checkCommand(argv: string[], deps: CliDeps): Promise<number> {
    const { values } = parseFlags(argv, { config: { type: "string" } }, false);
    if (values.help === true) {
        deps.stdout(COMMAND_HELP.check);
        return 0;
    }
    // Everything that is wrong ends up in the report, so the log need not say it too.
    const { config, engine } = deps.loadContext(values.config as string | undefined, { printsFailures: true });
    deps.stdout(`Config:      ${config.configPath} (valid)`);

    // Printed AS THEY SETTLE, not after the whole report is built: probing an
    // unreachable remote costs a full ssh connect timeout, and check used to
    // show nothing at all for the length of every remote in the config added
    // together. Each printer is idempotent and the report is replayed through
    // them at the end, so an engine that ignores onProgress (a fake, an older
    // one) prints exactly the same lines - just all at once, as before.
    let localsPrinted = false;
    /** Print the two local-binary lines once. */
    const printLocals = ({ localRsync, sshOk, untested }: Pick<CheckReport, "localRsync" | "sshOk" | "untested">): void => {
        if (localsPrinted) {
            return;
        }
        localsPrinted = true;
        // Nothing is run on the word of a config that is not in order. That
        // says nothing about rsync and ssh, and used to be told as if it did.
        const bad = `${untested === true ? "not tested" : "NOT USABLE"} (see the errors below)`;
        deps.stdout(`Local rsync: ${localRsync === null ? bad : `${localRsync.bin} ${localRsync.version}`}`);
        deps.stdout(`Local ssh:   ${sshOk ? "ok" : bad}`);
    };
    const used = new Set(config.targets.filter((target) => target.enabled).map((target) => target.remoteName));
    const remotesPrinted = new Set<string>();
    /** Print one remote's row once. */
    const printRemote = (remote: RemoteCheck): void => {
        if (remotesPrinted.has(remote.remote)) {
            return;
        }
        remotesPrinted.add(remote.remote);
        const resolved =
            remote.resolved === null
                ? ""
                : `, ${remote.resolved.user}@${remote.resolved.hostname}:${remote.resolved.port}`;
        const state = remote.reachable
            ? `reachable, rsync ${remote.rsyncVersion ?? "version unknown"}`
            : `NOT USABLE${used.has(remote.remote) ? "" : ", but no enabled target uses it"}${remote.error === null ? "" : ` - ${remote.error}`}`;
        deps.stdout(`Remote ${remote.remote} (${remote.kind}${resolved}): ${state}`);
    };

    const report = await engine.check({
        onProgress: (event) => {
            if (event.kind === "local") {
                printLocals(event);
            } else {
                printRemote(event.remote);
            }
        },
    });
    printLocals(report);
    for (const remote of report.remotes) {
        printRemote(remote);
    }

    if (report.jailLines.length > 0) {
        deps.stdout("");
        deps.stdout("Push jail (recommended, optional) - add these lines to the archive server's authorized_keys:");
        for (const jail of report.jailLines) {
            deps.stdout(`# target ${jail.target} via remote ${jail.remote}`);
            deps.stdout(jail.line);
        }
        const seen = new Set<string>();
        for (const jail of report.jailLines.filter((entry) => entry.sharesKeyWith.length > 0)) {
            if (!seen.has(jail.target)) {
                const names = [jail.target, ...jail.sharesKeyWith];
                names.forEach((name) => seen.add(name));
                deps.stdout(
                    `Warning: targets ${names.join(", ")} log in with the same key. The server looks at the first line with that key only, ` +
                        `so the jail of one refuses the others. Give each its own entry in "remotes", with its own key.`,
                );
            }
        }
        deps.stdout(
            "To install the jail, run on the archive server: npm install -g @daanvandenbergh/backupkit && sudo backupkit jail install",
        );
        deps.stdout(
            "(or copy dist/snapshots/internal/backupkit-remote.sh there yourself as /usr/local/bin/backupkit-remote, chmod 755)",
        );
        deps.stdout('To skip the jail for a target (an accepted risk), set "jail": false on it.');
    }
    for (const target of config.targets) {
        if (target.direction === "push" && !target.jail) {
            deps.stdout(
                `Warning: push target ${target.name} has the jail disabled ("jail": false) - its key gets whatever access the server grants it.`,
            );
        }
        // Only root can give a file away. Every file of a server that was backed up like that came back as one of the account "backup", and nothing had said so.
        const remote = config.remotes[target.remoteName];
        const account = remote?.kind === "explicit" ? remote.user : report.remotes.find((row) => row.remote === target.remoteName)?.resolved?.user;
        if (deps.euid === 0 && target.direction === "push" && target.enabled && target.rsync.preserveOwnership && account !== undefined && account !== "root") {
            deps.stdout(
                `Note: push target ${target.name} logs in as "${account}", so the server cannot keep whose file each one is: all of them belong to that account there, ` +
                    "and after a restore too. Pull instead if you need the owners back.",
            );
        }
    }

    // A remote's own row already read `NOT USABLE - <reason>`. Repeating
    // that exact sentence in the closing error block is the same fact twice, so
    // only errors NO row showed are printed here - the local rsync, the ssh
    // binary, a legacy on-disk layout. The COUNT below still comes from
    // report.errors: every problem is still counted, each is just stated once.
    const shownInRows = new Set(
        report.remotes.flatMap((remote) =>
            remote.error === null ? [] : [remoteCheckError(remote.remote, remote.error)],
        ),
    );
    for (const error of report.errors) {
        if (!shownInRows.has(error)) {
            deps.stderr(`Error: ${error}`);
        }
    }
    deps.stdout("");
    if (!report.ok) {
        deps.stdout(
            `Check FAILED - ${count(report.errors.length, "problem")} above ${report.errors.length === 1 ? "needs" : "need"} fixing before backups will run.`,
        );
        return 1;
    }

    // The config THIS check validated has to be the config the suggested
    // command will load. Only the config.jsonc or config.json of /etc/backupkit is
    // found without --config, so any other path is named explicitly - otherwise
    // `check` blessed ~/.backupkit/config.jsonc and then told the operator to
    // install a service that resolves root's /etc copy, or nothing at all.
    const flag = configFlag(config.configPath);
    deps.stdout("Check passed - backupkit is ready. Schedule it either way:");
    deps.stdout(`    in this session:   backupkit start${flag}`);
    if (report.encryptedKeys.length === 0) {
        // This check looked in the home of whoever runs it. The service saved root's, day after day, and called it a success.
        const rootsHome = deps.euid === 0 && (deps.env.HOME ?? homedir()) === userInfo().homedir;
        deps.stdout(
            config.homePaths.length === 0 || rootsHome
                ? `    as a root service: sudo backupkit service install${flag}`
                : `    as a root service: NOT YET - "~" in ${config.homePaths.join(", ")} is root's own home for a service. Write the whole path first.`,
        );
        // With sudo it was root's ssh_config that was used.
        const used = new Set(config.targets.filter(({ enabled }) => enabled).map((target) => target.remoteName));
        const aliases = Object.values(config.remotes).filter((remote) => remote.kind === "alias" && used.has(remote.name));
        if (aliases.length > 0 && deps.euid !== 0) {
            deps.stdout(
                `Note: ${count(aliases.length, "remote")} (${aliases.map((r) => r.name).join(", ")}) resolve${aliases.length === 1 ? "s" : ""} through ssh_config. ` +
                    "This check used YOURS; a root service uses root's ssh_config and root's agent, which is a different arrangement - verify it there, or switch to an explicit remote.",
            );
        } else if (aliases.length > 0 && deps.env.SSH_AUTH_SOCK) {
            // `sudo` can hand on the agent of whoever runs it. The service has none, and every one of its runs failed.
            deps.stdout(
                `Note: this check could use the keys in the ssh-agent of this session for ${count(aliases.length, "remote")} (${aliases.map((r) => r.name).join(", ")}), and a service has no such agent. ` +
                    "See whether it works without: sudo env -u SSH_AUTH_SOCK backupkit check" + flag,
            );
        }
    } else {
        // Not an error - a perfectly valid setup that simply belongs to `start`.
        const list = report.encryptedKeys.map((entry) => `${entry.key} (remote "${entry.remote}")`).join(", ");
        deps.stdout(
            `    as a root service: NOT POSSIBLE - ${list} ${report.encryptedKeys.length === 1 ? "is" : "are"} passphrase-protected, ` +
                "and a service has no terminal to unlock a key on. Give the service a key of its own with no " +
                'passphrase (ssh-keygen -t ed25519 -N "") to change that.',
        );
    }
    return 0;
}
