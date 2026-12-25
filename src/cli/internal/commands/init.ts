/**
 * The `backupkit init` command: write the fully commented starter
 * config.jsonc (from config/internal/starter.ts - never a second copy) at the
 * path the config resolution would find, refusing to overwrite an existing
 * config without --force. stdout is three lines; all explanation lives in the
 * file it wrote.
 */

import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import { normalizeConfigPath, SYSTEM_CONFIG_DIR } from "../../../config/config.js";
import { STARTER_CONFIG } from "../../../config/internal/starter.js";
import type { CliDeps } from "../context.js";
import { configFlag, parseFlags, UsageError } from "../context.js";
import { COMMAND_HELP } from "../help.js";

/**
 * Where init writes: --config / $BACKUPKIT_CONFIG as every other command reads it, else the first
 * probe directory for this identity (/etc/backupkit for root, else
 * ~/.backupkit) + config.jsonc. The HOME fallback matches config.ts's
 * `defaultProbeDirs` exactly (os.homedir(), never a literal "~") so init
 * always writes where loadConfig will later look.
 */
export function initPath(configArg: string | undefined, deps: CliDeps): string {
    const verbatim = configArg ?? (deps.env.BACKUPKIT_CONFIG || undefined);
    if (verbatim !== undefined) {
        const path = normalizeConfigPath(verbatim, deps.env.HOME ?? homedir());
        if (verbatim.endsWith("/") || deps.files.exists(`${path}/.`)) {
            // It became a FILE of that name, where the folder of the config belongs. Or it is there: that was "a config", which --force could not overwrite.
            throw new UsageError(`${verbatim} is a folder - name the file too: ${verbatim.replace(/\/+$/, "")}/config.jsonc`);
        }
        return path;
    }
    if (deps.euid === 0) {
        return "/etc/backupkit/config.jsonc";
    }
    return join(deps.env.HOME ?? homedir(), ".backupkit", "config.jsonc");
}

/** The `backupkit init` command entry. */
export async function initCommand(argv: string[], deps: CliDeps): Promise<number> {
    const { values } = parseFlags(argv, { force: { type: "boolean" }, config: { type: "string" } }, false);
    if (values.help === true) {
        deps.stdout(COMMAND_HELP.init);
        return 0;
    }
    const wanted = initPath(values.config as string | undefined, deps);
    // Refuse overwriting the target path or its sibling spelling. The sibling
    // is also what --force overwrites: config.json next to a new config.jsonc
    // would trip the "keep one" resolution error in every command.
    const sibling = ["config.jsonc", "config.json"].includes(basename(wanted)) ? wanted.replace(/json(c?)$/, (_, c: string) => (c === "" ? "jsonc" : "json")) : null;
    const found = [wanted, sibling].filter((path) => path !== null && deps.files.exists(path));
    if (found.length > 1) {
        deps.stderr(`There are two configs, ${found.join(" and ")}, and every command refuses to choose. Delete or rename one of them first.`);
        return 1;
    }
    const existing = found[0] ?? null;
    if (existing !== null && values.force !== true) {
        deps.stderr(`A config already exists at ${existing}. Pass --force to overwrite it.`);
        return 1;
    }
    const path = existing ?? wanted;
    // With the umask 002 that many Linux users have it was 0775 without this, and
    // the permission check of the very next command refused it.
    deps.files.mkdir(dirname(path), 0o755);
    deps.files.write(path, STARTER_CONFIG, 0o644);
    deps.stdout(`Wrote a starter config to ${path}`);
    // Every other command finds this path by itself, unless --config named it or
    // there is one for the whole machine: that comes first, and `check` said it
    // was ready. The service runs as root and looks in /etc/backupkit only.
    const shadowed = !deps.env.BACKUPKIT_CONFIG && ["config.jsonc", "config.json"].some((name) => deps.files.exists(join(SYSTEM_CONFIG_DIR, name)));
    const named = values.config === undefined && !shadowed ? "" : configFlag(path);
    deps.stdout(`Next, edit it to describe your backups, then check it with: backupkit check${named}`);
    deps.stdout(`Then register the daemon with: sudo backupkit service install${configFlag(path)}`);
    return 0;
}
