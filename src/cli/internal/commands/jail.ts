/**
 * The `backupkit jail` command: manage the `backupkit-remote` forced-command
 * script ON the archive server itself - `install` copies the script this
 * package ships to its well-known path (atomically: temp write + chmod +
 * rename, so a crash can never leave a half-written jail), and `status`
 * reports whether the installed copy matches the shipped one. Both verbs are
 * config-free: an archive server that only RECEIVES pushes has no backupkit
 * config, and neither verb needs one. Installation is deliberately a local
 * root action - the push client must never hold a credential that can rewrite
 * the server's jail (that would let a compromised client replace it), so the
 * update path is `npm update` plus this command, run by the server's admin.
 */

import { dirname, isAbsolute, join } from "node:path";

import type { CliDeps } from "../context.js";
import { pasteable } from "../../../ssh/internal/quote.js";
import { parseFlags, UsageError } from "../context.js";
import { COMMAND_HELP } from "../help.js";

/** The valid jail verbs, in help order. */
const VERBS = ["install", "status"] as const;

/** One jail verb. */
type Verb = (typeof VERBS)[number];

/** Where the jail script lives on an archive server - the path every generated forced command names. */
export const JAIL_INSTALL_PATH = "/usr/local/bin/backupkit-remote";

/**
 * The absolute path of the script this package ships, resolved relative to
 * the CLI entry: `<dist|src>/cli/main.js -> <dist|src>/snapshots/internal/
 * backupkit-remote.sh`. The same relative shape holds in the built package
 * and in the source tree, so tests and production resolve identically.
 */
function shippedScriptPath(deps: CliDeps): string {
    return join(dirname(deps.cliPath), "..", "snapshots", "internal", "backupkit-remote.sh");
}

/**
 * Read the shipped script, or null (with the error printed) when this
 * install of the package is missing it - a broken or partial install.
 */
function readShipped(deps: CliDeps): string | null {
    const path = shippedScriptPath(deps);
    if (!deps.files.exists(path)) {
        deps.stderr(`Error: this backupkit installation is missing its jail script (expected at ${path}) - reinstall the package.`);
        return null;
    }
    return deps.files.read(path);
}

/**
 * Install (or update) the jail script at `dest`. Idempotent: an up-to-date
 * copy is left alone apart from re-asserting mode 0755. The write is
 * temp-file + rename so an interrupted install can never leave a truncated
 * script answering push connections.
 */
function install(deps: CliDeps, dest: string): number {
    const shipped = readShipped(deps);
    if (shipped === null) {
        return 1;
    }
    const existing = deps.files.exists(dest) ? deps.files.read(dest) : null;
    if (existing === shipped) {
        // Mode is re-asserted even on a byte-identical copy: a 0644 jail
        // rejects every push with a bare "Permission denied".
        deps.files.chmod(dest, 0o755);
        deps.stdout(`Jail script at ${dest} is already up to date.`);
        return 0;
    }
    deps.files.mkdir(dirname(dest));
    const temp = `${dest}.backupkit-install`;
    deps.files.write(temp, shipped, 0o755);
    // write()'s mode is masked by the process umask; chmod is not.
    deps.files.chmod(temp, 0o755);
    deps.files.rename(temp, dest);
    deps.stdout(existing === null ? `Jail script installed at ${dest}.` : `Jail script at ${dest} updated.`);
    deps.stdout("The authorized_keys lines that use it are printed by `backupkit check` on each push client.");
    return 0;
}

/**
 * The exact command that installs to `dest` - carrying `--path` through
 * whenever `dest` is not the default. A bare "run: sudo backupkit jail install"
 * printed under `jail status --path /opt/bk/backupkit-remote` names a command
 * that writes to a DIFFERENT file than the one just reported on, so following
 * the instruction leaves the reported path exactly as broken as it was.
 */
function installCommandFor(dest: string): string {
    return dest === JAIL_INSTALL_PATH
        ? "sudo backupkit jail install"
        : `sudo backupkit jail install --path ${pasteable(dest)}`;
}

/** Report whether the installed copy at `dest` matches the shipped script and can be run. Exit 0 only when both are so. */
function status(deps: CliDeps, dest: string): number {
    const shipped = readShipped(deps);
    if (shipped === null) {
        return 1;
    }
    if (!deps.files.exists(dest)) {
        deps.stdout(`Jail script: not installed at ${dest}. Install it with: ${installCommandFor(dest)}`);
        return 1;
    }
    if (deps.files.read(dest) !== shipped) {
        deps.stdout(
            `Jail script: ${dest} differs from the version this package ships (${deps.version}) - an old copy can miss a security fix or reject backups. Update it with: ${installCommandFor(dest)}`,
        );
        return 1;
    }
    const mode = deps.files.mode(dest);
    const wrong =
        (mode & 0o022) !== 0
            ? ["other accounts may change it", "it is no jail"]
            : // sshd starts it as the account that logs in, and that one gets a bare "Permission denied".
              (mode & 0o555) !== 0o555
              ? ["not every account may read and run it", "pushes can be rejected"]
              : null;
    if (wrong !== null) {
        deps.stdout(
            `Jail script: ${dest} is up to date, but ${wrong[0]} (mode ${mode.toString(8).padStart(4, "0")}), so ${wrong[1]}. Repair it with: ${installCommandFor(dest)}`,
        );
        return 1;
    }
    deps.stdout(`Jail script: ${dest} is up to date (package ${deps.version}).`);
    return 0;
}

/**
 * The passive drift check `main()` runs on EVERY invocation: non-null exactly
 * when a jail script IS installed at the well-known path but differs from the
 * one this package ships. A machine with no installed script (not an archive
 * server, or a hand-placed copy elsewhere) gets no warning, and any read
 * error is treated as "nothing to say" - a nag must never break a command.
 */
export function jailDriftWarning(deps: CliDeps): string | null {
    try {
        if (!deps.files.exists(JAIL_INSTALL_PATH)) {
            return null;
        }
        const shipped = shippedScriptPath(deps);
        if (!deps.files.exists(shipped) || deps.files.read(JAIL_INSTALL_PATH) === deps.files.read(shipped)) {
            return null;
        }
        return `Warning: the jail script at ${JAIL_INSTALL_PATH} does not match the version this backupkit ships (${deps.version}) - an old copy can miss a security fix or reject backups to this server. Update it with: sudo backupkit jail install`;
    } catch {
        return null;
    }
}

/** The `backupkit jail <verb>` command entry. */
export async function jailCommand(argv: string[], deps: CliDeps): Promise<number> {
    const { values, positionals } = parseFlags(argv, { path: { type: "string" } }, true);
    if (values.help === true) {
        deps.stdout(COMMAND_HELP.jail);
        return 0;
    }
    const verb = positionals[0] as Verb | undefined;
    if (verb === undefined || !VERBS.includes(verb) || positionals.length > 1) {
        throw new UsageError(`jail needs one verb: ${VERBS.join(", ")}`);
    }
    const dest = (values.path as string | undefined) ?? JAIL_INSTALL_PATH;
    if (!isAbsolute(dest)) {
        throw new UsageError(`--path must be absolute (got "${dest}")`);
    }
    if (verb === "install" && deps.euid !== 0) {
        deps.stderr(`"backupkit jail install" needs root. Run: ${installCommandFor(dest)}`);
        return 1;
    }
    return verb === "install" ? install(deps, dest) : status(deps, dest);
}
