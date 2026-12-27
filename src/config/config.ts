/**
 * Config loading: `resolveConfigPath` (the 4-step resolution order, identical
 * for every command) and the synchronous `loadConfig` (read + include-merge ->
 * validate -> resolve defaults). The only filesystem the config module ever
 * touches is the config file itself, the files its `include` names, and
 * existence probes of the two candidate filenames.
 */

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { ConfigError } from "../shared/errors.js";
import { loadDocument } from "./internal/include.js";
import { expandHome, SSH_EXPANDS } from "./internal/home.js";
import { strayNote } from "./internal/jsonc.js";
import { validateConfig } from "./internal/validate.js";
import { resolveConfig } from "./internal/defaults.js";
import type { ResolvedConfig } from "./types.js";

/** Injectable inputs for path resolution (tests never touch /etc). */
export interface ResolvePathOptions {
    /** Environment variables (BACKUPKIT_CONFIG, HOME are read). Default process.env. */
    env?: Record<string, string | undefined>;
    /**
     * Directories probed for config.jsonc/config.json, in order. Default:
     * /etc/backupkit, then ~/.backupkit.
     */
    probeDirs?: string[];
}

/** Injectable inputs for loadConfig (superset of path resolution). */
export interface LoadConfigOptions extends ResolvePathOptions {
    /** Effective uid for the stateDir default. Default: process.getuid?.(). */
    euid?: number | null;
    /** Home directory for the stateDir default. Default: os.homedir(). */
    homeDir?: string;
    /** Host platform for the root stateDir default (Linux /var/lib vs macOS /var/db). Default: process.platform. */
    platform?: NodeJS.Platform;
}

/**
 * The system-wide config directory - the FIRST place every identity looks, and
 * the only one a root service finds without an explicit `--config`. Anything
 * outside it has to be named on the command line, so the CLI compares against
 * this rather than hard-coding the path a second time.
 */
export const SYSTEM_CONFIG_DIR = "/etc/backupkit";

/** The default probe directories for the given environment. */
function defaultProbeDirs(env: Record<string, string | undefined>): string[] {
    return [SYSTEM_CONFIG_DIR, join(env.HOME ?? homedir(), ".backupkit")];
}

/**
 * Put one config-path candidate into the single normal form every path in a
 * ResolvedConfig is in: NUL/newline refused, then made absolute against the
 * current working directory and normalized (`.`/`..`/duplicate slashes gone).
 *
 * `configPath` is not just a file to read - it is a ResolvedConfig member, and
 * `dirname(configPath)` feeds the unit's `ReadWritePaths`, the default
 * `knownHostsFile` location, and the unit's `ExecStart`. A relative
 * `--config config.jsonc` therefore produced `ReadWritePaths="."` and
 * `ExecStart=... "--config" "config.jsonc"` in a ROOT unit that systemd starts
 * with cwd `/` (a crash loop), and a cwd-dependent host-key store where an
 * interactive `check` from another directory pins a fresh key instead of
 * comparing against the pinned one.
 *
 * Whitespace and quotes are refused for the same reason `validate.ts` refuses
 * them in `identityFile`, `knownHostsFile`, `rsyncBin`, `sshBin` and a push
 * `destination` (its `checkPath`, `noWhitespaceQuotes` branch): the synthesized
 * default `knownHostsFile` is `dirname(configPath)/known_hosts`, and that path
 * lands inside rsync's `-e` value, which is a COMMAND STRING rsync word-splits
 * before exec. `--config "/Volumes/My Disk/backupkit/config.jsonc"` therefore
 * truncated `UserKnownHostsFile` and failed every remote transfer, estimate and
 * restore while `check` (argv-spawned ssh) still reported the host reachable -
 * and `--config "/tmp/a -o ProxyCommand=/tmp/evil/x/config.jsonc"` produced the
 * token `-o ProxyCommand=/tmp/evil/x/known_hosts`, which ssh executes via
 * `/bin/sh -c`: root code execution from a path that never reached the gate
 * every explicitly-written path already passes through.
 */
export function normalizeConfigPath(value: string, home: string): string {
    if (value === "") {
        // `--config "$CFG"` with CFG not set. Any other config that is found
        // instead is the wrong one, and `prune` and `run` act on it.
        throw new ConfigError("config file path is empty - is the variable in your --config argument set?");
    }
    const expanded = expandHome(value, home);
    if ("error" in expanded) {
        throw new ConfigError(`config file path: ${expanded.error}${strayNote(value)}`);
    }
    // First, so that the folder a relative path starts from is judged as well: from
    // "/Volumes/My Disk", `check` passed and no backup over ssh ever worked.
    value = resolve(expanded.path);
    if (/[\0\n\r]/.test(value)) {
        throw new ConfigError("config file path may not contain NUL or newline characters");
    }
    if (/[\s'"]/.test(value)) {
        throw new ConfigError(
            "config file path may not contain whitespace or quote characters. " +
                "Fix: move the config to a path without spaces or quotes - its directory becomes the default " +
                `known_hosts location, which rsync word-splits out of its -e command string${strayNote(value)}`,
        );
    }
    if (SSH_EXPANDS.test(value)) {
        throw new ConfigError(
            'config file path may not contain "%" or "${" - its directory becomes the default known_hosts location, and ssh replaces them there',
        );
    }
    return value;
}

/**
 * Resolve the config file path using the fixed order: (1) the CLI --config
 * argument, (2) $BACKUPKIT_CONFIG, (3) /etc/backupkit/,
 * (4) ~/.backupkit/ - the directory steps probe
 * config.jsonc then config.json and fail loudly when BOTH exist ("keep one").
 * A missing path from steps 1-2 is a ConfigError, never a fallthrough;
 * nothing found anywhere is a ConfigError listing every probed path. Whatever
 * the source, the returned path is absolute and normalized
 * (`normalizeConfigPath`).
 */
export function resolveConfigPath(cliArg?: string, options?: ResolvePathOptions): string {
    const env = options?.env ?? process.env;
    // `--config ~/x` normally arrives already expanded by the shell, but
    // `BACKUPKIT_CONFIG=~/x` in a unit file or a launchd plist does not: there
    // is no shell there to do it.
    const home = env.HOME ?? homedir();
    const verbatim = cliArg ?? (env.BACKUPKIT_CONFIG || undefined);
    if (verbatim !== undefined) {
        const path = normalizeConfigPath(verbatim, home);
        if (!existsSync(path)) {
            throw new ConfigError(`config file not found: ${path}${strayNote(verbatim)}`);
        }
        return path;
    }
    const probeDirs = options?.probeDirs ?? defaultProbeDirs(env);
    const probed: string[] = [];
    for (const dir of probeDirs) {
        const jsonc = join(dir, "config.jsonc");
        const json = join(dir, "config.json");
        const hasJsonc = existsSync(jsonc);
        const hasJson = existsSync(json);
        if (hasJsonc && hasJson) {
            throw new ConfigError(`both ${jsonc} and ${json} exist - keep one`);
        }
        if (hasJsonc) {
            return normalizeConfigPath(jsonc, home);
        }
        if (hasJson) {
            return normalizeConfigPath(json, home);
        }
        probed.push(jsonc, json);
    }
    throw new ConfigError(`no config file found (looked for ${probed.join(", ")}) - run "backupkit init" to create one`);
}

/**
 * Load, parse, validate, and resolve the config - synchronous, no I/O beyond
 * the config file and any file its `include` chain names. Any extension is
 * parsed as JSONC (valid JSON is a strict subset). Throws ConfigError on every
 * failure mode.
 */
export function loadConfig(cliArg?: string, options?: LoadConfigOptions): ResolvedConfig {
    const path = resolveConfigPath(cliArg, options);
    const home = options?.homeDir ?? options?.env?.HOME ?? homedir();
    const { root, included } = loadDocument(path, home);
    const config = resolveConfig(validateConfig(root, home), path, {
        euid: options?.euid !== undefined ? options.euid : (process.getuid?.() ?? null),
        env: options?.env ?? process.env,
        homeDir: options?.homeDir ?? homedir(),
        platform: options?.platform ?? process.platform,
    });
    return { ...config, includedFiles: included };
}
