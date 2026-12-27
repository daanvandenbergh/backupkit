/**
 * The hand-rolled config validator: walks the JSONC node tree, fails on the
 * FIRST error with a ConfigError shaped `<file>:<line>: <dotted.path>:
 * <problem>`, rejects unknown keys at every object level, and enforces the
 * full cross-field matrix (remote alias-XOR-explicit shape, the schedule
 * anchor matrix, path rules, grammars). Touches no filesystem - the config
 * file's text is the only input. Non-fatal findings (unreferenced remotes)
 * become warnings.
 */

import { isIPv6 } from "node:net";

import { ConfigError } from "../../shared/errors.js";
import { isValidBwlimit, parseMinFree } from "../../shared/format.js";
import { shutOut } from "./exclude.js";
import { expandHome, SSH_EXPANDS } from "./home.js";
import type {
    AliasRemoteConfig,
    ExplicitRemoteConfig,
    LogLevel,
    RemoteConfig,
    RetentionConfig,
    ScheduleInput,
    TargetConfig,
} from "../types.js";
import { invisible, STRAY, strayNote, type JsoncArrayNode, type JsoncNode, type JsoncObjectNode } from "./jsonc.js";

/** One validated remote with its document-order position preserved. */
export interface ValidatedRemote {
    /** The remote's key in the `remotes` record. */
    name: string;
    /** The validated remote shape. */
    remote: RemoteConfig;
}

/** One validated target with its document-order position preserved. */
export interface ValidatedTarget {
    /** The target's key in the `targets` record. */
    name: string;
    /** The validated target shape. */
    target: TargetConfig;
}

/**
 * Validator output: the config with grammar and cross-field rules enforced,
 * remotes/targets as document-ordered arrays, defaults NOT yet filled
 * (that is `defaults.ts`'s job).
 */
export interface ValidatedConfig {
    /** Instance label, if written. */
    name?: string;
    /** Remotes in document order. */
    remotes: ValidatedRemote[];
    /** Targets in document order (= run order). */
    targets: ValidatedTarget[];
    /** Top-level default retention, if written. */
    retention?: RetentionConfig;
    /** Run-report root override, if written. */
    stateDir?: string;
    /** Logging settings, if written. */
    logging?: {
        /** Minimum level to emit, if written. */
        level?: LogLevel;
        /** Log file path, if written. */
        file?: string;
    };
    /** Local rsync binary override, if written. */
    rsyncBin?: string;
    /** Local ssh binary override, if written. */
    sshBin?: string;
    /** The fields whose path was written with `~`. */
    homePaths: string[];
    /** Non-fatal findings for the caller to log (e.g. unreferenced remotes). */
    warnings: string[];
}

/**
 * Record-key charset for remote and target names. '@' is allowed after the
 * first character (`mail@srv1`): a name becomes a path component under the
 * destination and never a host token, so it cannot create an `rsync user@host:`
 * split - that split needs a ':' before the first '/', and every destination
 * path is absolute. It is also inside ssh/'s bare-argument allowlist
 * ([A-Za-z0-9._/@:=+,-]), so it survives a restrictedShell remote unquoted.
 */
const NAME_REGEX = /^[a-z0-9][a-z0-9._@-]*$/;

/** What rsync puts a backslash before in the path that it asks of the other side. */
const ESCAPED_BY_RSYNC = /[\\!#$&;|<>(){}`]/;

/** ssh_config alias charset - excludes whitespace, quotes, ':', '@', '/', and a leading '-' by construction. */
const ALIAS_REGEX = /^[a-z0-9_][a-z0-9._-]*$/i;

/**
 * Hostname / IPv4 charset - a POSITIVE charset, mirroring ALIAS_REGEX: letters,
 * digits, '.', '-', '_', never a leading '-'.
 *
 * A blacklist is not enough here. `host` reaches `formatEndpoint`, which emits
 * `user@host:path`, and rsync treats an argument whose first '/' precedes the
 * first ':' as a LOCAL path - so a host of "10.0.0.5/x" silently turned a push
 * target's destination into a local relative directory. A leading '-' becomes
 * an ssh OPTION ("-oProxyCommand=..."), a NUL makes spawn throw a raw
 * ERR_INVALID_ARG_VALUE instead of a config error, and a control character
 * reaches the operator's terminal through error messages.
 */
const HOST_REGEX = /^[a-z0-9_][a-z0-9._-]*$/i;

/**
 * Unbracketed IPv6 literal, with an optional zone id - the documented form for
 * `host` (formatEndpoint adds the brackets, so a pre-bracketed "[::1]" would be
 * double-bracketed and is rejected).
 */
const HOST_IPV6_REGEX = /^[0-9a-f:]+(%[a-z0-9._-]+)?$/i;

/** SSH username charset. */
const USER_REGEX = /^[a-z_][a-z0-9._-]{0,31}$/i;

/** "HH:MM" 24-hour anchor. */
const AT_REGEX = /^([01][0-9]|2[0-3]):[0-5][0-9]$/;

/** Passphrase source grammar: "file:/abs/path", or "file:~/path". */
const PASSPHRASE_FILE_REGEX = /^file:[/~].+/;

/** The seven weekday short names, Monday first. */
const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;

/** The five schedule intervals. */
const INTERVALS = ["minute", "hour", "day", "week", "month"] as const;

/** The four log levels. */
const LOG_LEVELS = ["error", "warn", "info", "debug"] as const;

/** The six retention rule keys. */
const RETENTION_KEYS = ["keepLast", "keepHourly", "keepDaily", "keepWeekly", "keepMonthly", "keepYearly"] as const;

/**
 * Normalize a validated absolute path: collapse duplicate slashes and strip a
 * trailing slash. This is the ONE normal form every path in a ResolvedConfig
 * is in - see `expectPath`, which applies it to every path it returns, and
 * `checkSnapshotRoots`, which relies on it for prefix comparison.
 */
function normalizePath(value: string): string {
    const collapsed = value.replace(/\/{2,}/g, "/");
    return collapsed.length > 1 ? collapsed.replace(/\/$/, "") : collapsed;
}

/**
 * Which host a path field names. `~` expands against the running user's home
 * for a "local" path and is refused for a "remote" one - see `checkPath`.
 */
type PathSide = "local" | "remote";

/** Stateful single-pass validator bound to one file. */
class Validator {
    /** Non-fatal findings accumulated during validation. */
    readonly warnings: string[] = [];

    /** The fields whose path was written with `~`. */
    readonly homePaths: string[] = [];

    /**
     * Bind the validator to the home directory that `~` expands against (see
     * `expandHome`; the caller passes the running user's home, so a root
     * service expands against root's). The reporting filename is NOT bound
     * here - it comes from each node, since `include` lets one tree span
     * several files.
     */
    constructor(private readonly home: string) {}

    /** Throw the fail-first ConfigError: `<file>:<line>: <dotted.path>: <problem>`. */
    private fail(node: JsoncNode, path: string, problem: string): never {
        // The value looks right, and the message said of a right one what is wrong with it. "Its", because it can be the key that is refused.
        const why = node.kind !== "string" || problem.includes("invisible character") ? "" : strayNote(node.value, "its value");
        throw new ConfigError(`${node.file}:${node.line}: ${path}: ${problem}${why}`, {
            file: node.file,
            line: node.line,
            path,
        });
    }

    /** Require an object node. */
    private expectObject(node: JsoncNode, path: string): JsoncObjectNode {
        if (node.kind !== "object") {
            this.fail(node, path, "expected an object");
        }
        return node;
    }

    /** Require a string node and return its value. */
    private expectString(node: JsoncNode, path: string): string {
        if (node.kind !== "string") {
            this.fail(node, path, "expected a string");
        }
        return node.value;
    }

    /** Require a boolean node and return its value. */
    private expectBool(node: JsoncNode, path: string): boolean {
        if (node.kind !== "boolean") {
            this.fail(node, path, "expected a boolean");
        }
        return node.value;
    }

    /** Require an integer node within [min, max] and return its value. */
    private expectInt(node: JsoncNode, path: string, min: number, max: number, problem: string): number {
        if (node.kind !== "number" || !Number.isInteger(node.value) || node.value < min || node.value > max) {
            this.fail(node, path, problem);
        }
        return node.value;
    }

    /** Require a string node whose value is one of the given options. */
    private expectEnum<T extends string>(node: JsoncNode, path: string, options: readonly T[]): T {
        const value = this.expectString(node, path);
        if (!(options as readonly string[]).includes(value)) {
            this.fail(node, path, `expected one of ${options.map((option) => `"${option}"`).join(", ")}`);
        }
        return value as T;
    }

    /** Warn about a character that came along with a copied path or pattern: nothing has that name, and it looks right. */
    private warnStray(path: string, value: string): void {
        const stray = STRAY.exec(value)?.[0];
        if (stray !== undefined) {
            this.warnings.push(`${path}: "${value}" has ${invisible(stray)}, in it - delete that, unless the name on the disk has it too`);
        }
    }

    /** Reject any key of `obj` not in the allowed list (first offender, document order). */
    private rejectUnknownKeys(obj: JsoncObjectNode, path: string, allowed: readonly string[]): void {
        for (const [key, valueNode] of obj.entries) {
            if (!allowed.includes(key)) {
                this.fail(valueNode, path === "" ? key : `${path}.${key}`, `unknown key "${key}"${strayNote(key)}`);
            }
        }
    }

    /**
     * Require an absolute path with the universal path rules: a leading `~`
     * expanded against the running user's home (LOCAL paths only), no NUL or
     * newline, absolute, and no `.` or `..` component. With
     * `noWhitespaceQuotes` (paths that enter rsync's -e string or a remote
     * command) whitespace and quote characters are also rejected. The RETURNED
     * value is normalized (duplicate slashes collapsed, trailing slash
     * stripped).
     *
     * Normalizing HERE, once, is load-bearing rather than cosmetic. A target's
     * `destination` reaches the push jail twice by two different routes: the
     * literal string is baked into the `authorized_keys` forced command as
     * `$ROOT`, while every path operand sent to that jail is built with
     * `posix.join`, which normalizes. The jail compares them as literal string
     * prefixes, so any non-normal form ("/srv/backups//archive") makes every
     * remote command fail the prefix test and be rejected - after the config
     * validated and `check` reported OK. A `..` component is worse: the jail
     * refuses to start at all, so even the version probe is rejected. Both
     * cases are unrepresentable once every path leaves this function in the
     * same normal form the operands are built in.
     */
    private expectPath(node: JsoncNode, path: string, noWhitespaceQuotes: boolean, side: PathSide): string {
        return this.checkPath(node, path, this.expectString(node, path), noWhitespaceQuotes, side);
    }

    /**
     * `expectPath` for a local path that ssh gets as the value of an option:
     * no whitespace or quotes, and nothing that ssh expands. It would look for
     * `/keys/50%h` under another name, and say that the server refused the key.
     */
    private expectSshPath(node: JsoncNode, path: string): string {
        const value = this.expectPath(node, path, true, "local");
        if (SSH_EXPANDS.test(value)) {
            this.fail(node, path, `path may not contain "%" or "\${", because ssh replaces them - rename that file or folder`);
        }
        return value;
    }

    /**
     * `expectPath`'s rules applied to a path that is only PART of the node's
     * string - today the remainder of a `"file:/abs/path"` passphrase source,
     * which is published as an absolute path in the ResolvedConfig and so must
     * be in the same normal form as every other path there. Errors are reported
     * against the node, at the field's dotted path.
     */
    private checkPath(
        node: JsoncNode,
        path: string,
        value: string,
        noWhitespaceQuotes: boolean,
        side: PathSide,
    ): string {
        this.warnStray(path, value);
        if (value.startsWith("~")) {
            // A REMOTE path is not ours to expand: this machine's home says
            // nothing about the archive host's, and the expansion would be
            // baked into the jail's $ROOT and every path operand compared
            // against it. rsync/ssh would expand it on the far side, but only
            // for some spellings and never for the jail's prefix test - so a
            // config that looked fine here would fail every transfer there.
            if (side === "remote") {
                this.fail(node, path, '"~" is not expanded for a path on the remote - write the absolute path as it is on that host');
            }
            const expanded = expandHome(value, this.home);
            if ("error" in expanded) {
                this.fail(node, path, expanded.error);
            }
            value = expanded.path;
            this.homePaths.push(path);
        }
        if (/[\0\n\r]/.test(value)) {
            this.fail(node, path, "path may not contain NUL or newline characters");
        }
        if (!value.startsWith("/")) {
            this.fail(node, path, "must be an absolute path");
        }
        if (noWhitespaceQuotes && /[\s'"]/.test(value)) {
            this.fail(node, path, "path may not contain whitespace or quote characters");
        }
        const normalized = normalizePath(value);
        if (normalized.split("/").some((component) => component === "." || component === "..")) {
            this.fail(node, path, 'path may not contain a "." or ".." component - write the resolved absolute path');
        }
        return normalized;
    }

    /** Require a record key to match the shared name charset. */
    private checkName(node: JsoncNode, path: string, key: string): void {
        if (!NAME_REGEX.test(key) || key.length > 64) {
            this.fail(
                node,
                path,
                `invalid name "${key}" - names must match /^[a-z0-9][a-z0-9._@-]*$/ and be at most 64 characters${strayNote(key)}`,
            );
        }
    }

    /** Validate one remote object: the alias XOR explicit discriminated shape. */
    private validateRemote(node: JsoncNode, path: string): RemoteConfig {
        const obj = this.expectObject(node, path);
        if (obj.entries.has("alias")) {
            // `restrictedShell` is the one companion field: it describes the
            // remote's SHELL (which ssh_config cannot express), not an ssh
            // option, so the "put it in ssh_config" answer does not apply.
            for (const [key, valueNode] of obj.entries) {
                if (key !== "alias" && key !== "restrictedShell") {
                    this.fail(
                        valueNode,
                        `${path}.${key}`,
                        `alias remotes take no other fields - host, user, key, and port come from ssh_config; use an explicit remote for per-field control${strayNote(key, "this field")}`,
                    );
                }
            }
            const aliasNode = obj.entries.get("alias")!;
            const alias = this.expectString(aliasNode, `${path}.alias`);
            if (!ALIAS_REGEX.test(alias) || alias.length > 64) {
                this.fail(
                    aliasNode,
                    `${path}.alias`,
                    "invalid alias - must match /^[a-z0-9_][a-z0-9._-]*$/i and be at most 64 characters (no whitespace, quotes, ':', '@', or '/')",
                );
            }
            const remote: AliasRemoteConfig = { alias };
            const aliasShellNode = obj.entries.get("restrictedShell");
            if (aliasShellNode !== undefined) {
                remote.restrictedShell = this.expectBool(aliasShellNode, `${path}.restrictedShell`);
            }
            return remote;
        }
        this.rejectUnknownKeys(obj, path, [
            "host",
            "user",
            "port",
            "identityFile",
            "passphrase",
            "knownHostsFile",
            "restrictedShell",
        ]);
        for (const required of ["host", "user", "identityFile"]) {
            if (!obj.entries.has(required)) {
                this.fail(obj, `${path}.${required}`, "required field missing");
            }
        }
        const hostNode = obj.entries.get("host")!;
        const host = this.expectString(hostNode, `${path}.host`);
        if (host.length > 253 || !(HOST_REGEX.test(host) || (HOST_IPV6_REGEX.test(host) && isIPv6(host)))) {
            this.fail(
                hostNode,
                `${path}.host`,
                "invalid host - must be a hostname or IPv4 matching /^[a-z0-9_][a-z0-9._-]*$/i, or an " +
                    "unbracketed IPv6 literal, at most 253 characters (no whitespace, quotes, '@', '/', " +
                    "control characters, or a leading '-')",
            );
        }
        const userNode = obj.entries.get("user")!;
        const user = this.expectString(userNode, `${path}.user`);
        if (!USER_REGEX.test(user)) {
            this.fail(userNode, `${path}.user`, "invalid ssh user - must match /^[a-z_][a-z0-9._-]{0,31}$/i");
        }
        const remote: ExplicitRemoteConfig = {
            host,
            user,
            identityFile: this.expectSshPath(obj.entries.get("identityFile")!, `${path}.identityFile`),
        };
        const portNode = obj.entries.get("port");
        if (portNode !== undefined) {
            remote.port = this.expectInt(portNode, `${path}.port`, 1, 65535, "expected an integer between 1 and 65535");
        }
        const passphraseNode = obj.entries.get("passphrase");
        if (passphraseNode !== undefined) {
            const passphrase = this.expectString(passphraseNode, `${path}.passphrase`);
            if (passphrase !== "prompt" && !PASSPHRASE_FILE_REGEX.test(passphrase)) {
                this.fail(
                    passphraseNode,
                    `${path}.passphrase`,
                    'passphrase must be "file:/path" or "prompt" - never the passphrase itself',
                );
            }
            // The remainder of "file:..." is published as an absolute path
            // (defaults.ts slices the prefix off), so it gets the SAME treatment
            // identityFile gets - the prefix test alone accepted ".." escapes,
            // duplicate slashes, spaces, quotes, and embedded newlines.
            remote.passphrase =
                passphrase === "prompt"
                    ? passphrase
                    : `file:${this.checkPath(passphraseNode, `${path}.passphrase`, passphrase.slice("file:".length), true, "local")}`;
        }
        const knownHostsNode = obj.entries.get("knownHostsFile");
        if (knownHostsNode !== undefined) {
            remote.knownHostsFile = this.expectSshPath(knownHostsNode, `${path}.knownHostsFile`);
        }
        const shellNode = obj.entries.get("restrictedShell");
        if (shellNode !== undefined) {
            remote.restrictedShell = this.expectBool(shellNode, `${path}.restrictedShell`);
        }
        return remote;
    }

    /** Validate a retention rules object (non-empty, non-negative integer counts). */
    private validateRetention(node: JsoncNode, path: string): RetentionConfig {
        const obj = this.expectObject(node, path);
        this.rejectUnknownKeys(obj, path, RETENTION_KEYS);
        if (obj.entries.size === 0) {
            this.fail(
                obj,
                path,
                "empty retention {} - omit retention to keep everything forever, or set retention: false on a target",
            );
        }
        const retention: RetentionConfig = {};
        for (const key of RETENTION_KEYS) {
            const valueNode = obj.entries.get(key);
            if (valueNode !== undefined) {
                retention[key] = this.expectInt(
                    valueNode,
                    `${path}.${key}`,
                    0,
                    Number.MAX_SAFE_INTEGER,
                    "expected a non-negative integer",
                );
            }
        }
        return retention;
    }

    /** Validate a schedule object against the interval/anchor matrix. */
    private validateSchedule(node: JsoncNode, path: string): ScheduleInput {
        const obj = this.expectObject(node, path);
        this.rejectUnknownKeys(obj, path, ["interval", "intervalCount", "at", "on", "dayOfMonth"]);
        const intervalNode = obj.entries.get("interval");
        if (intervalNode === undefined) {
            this.fail(obj, `${path}.interval`, "required field missing");
        }
        const schedule: ScheduleInput = { interval: this.expectEnum(intervalNode, `${path}.interval`, INTERVALS) };
        const countNode = obj.entries.get("intervalCount");
        if (countNode !== undefined) {
            schedule.intervalCount = this.expectInt(
                countNode,
                `${path}.intervalCount`,
                1,
                // Far beyond this the next run has no valid date, and one such
                // target made `status` fail for all of them.
                525_600,
                "expected an integer between 1 and 525600 (a year in minutes)",
            );
        }
        const atNode = obj.entries.get("at");
        if (atNode !== undefined) {
            if (schedule.interval === "minute" || schedule.interval === "hour") {
                this.fail(atNode, `${path}.at`, '"at" is only valid for intervals "day", "week", and "month"');
            }
            const at = this.expectString(atNode, `${path}.at`);
            if (!AT_REGEX.test(at)) {
                this.fail(atNode, `${path}.at`, '"at" must be "HH:MM" (24-hour UTC, e.g. "03:00")');
            }
            schedule.at = at;
        }
        const onNode = obj.entries.get("on");
        if (onNode !== undefined) {
            if (schedule.interval !== "week") {
                this.fail(onNode, `${path}.on`, '"on" is only valid for interval "week"');
            }
            schedule.on = this.expectEnum(onNode, `${path}.on`, WEEKDAYS);
        }
        const dayNode = obj.entries.get("dayOfMonth");
        if (dayNode !== undefined) {
            if (schedule.interval !== "month") {
                this.fail(dayNode, `${path}.dayOfMonth`, '"dayOfMonth" is only valid for interval "month"');
            }
            schedule.dayOfMonth = this.expectInt(
                dayNode,
                `${path}.dayOfMonth`,
                1,
                28,
                "expected an integer between 1 and 28",
            );
        }
        return schedule;
    }

    /** Validate a per-target rsync options object. */
    private validateRsyncOptions(node: JsoncNode, path: string): TargetConfig["rsync"] {
        const obj = this.expectObject(node, path);
        this.rejectUnknownKeys(obj, path, [
            "compress",
            "bwlimit",
            "ioTimeoutSec",
            "xattrs",
            "preserveOwnership",
            "preserveDevices",
            "remoteRsyncBin",
            "verify",
        ]);
        const options: NonNullable<TargetConfig["rsync"]> = {};
        for (const key of ["compress", "xattrs", "preserveOwnership", "preserveDevices", "verify"] as const) {
            const valueNode = obj.entries.get(key);
            if (valueNode !== undefined) {
                options[key] = this.expectBool(valueNode, `${path}.${key}`);
            }
        }
        const bwlimitNode = obj.entries.get("bwlimit");
        if (bwlimitNode !== undefined) {
            const bwlimit = this.expectString(bwlimitNode, `${path}.bwlimit`);
            if (!isValidBwlimit(bwlimit)) {
                this.fail(
                    bwlimitNode,
                    `${path}.bwlimit`,
                    'bwlimit must be a number with an optional K/M/G suffix (a bare number is KiB/s): "0" for no limit, ' +
                        'or "0.5" (512 bytes a second) up to "1024G"',
                );
            }
            options.bwlimit = bwlimit;
        }
        const timeoutNode = obj.entries.get("ioTimeoutSec");
        if (timeoutNode !== undefined) {
            options.ioTimeoutSec = this.expectInt(
                timeoutNode,
                `${path}.ioTimeoutSec`,
                1,
                // A day. From 2^31 on rsync itself refuses it, on every run.
                86_400,
                "expected an integer between 1 and 86400 (a day)",
            );
        }
        const remoteRsyncNode = obj.entries.get("remoteRsyncBin");
        if (remoteRsyncNode !== undefined) {
            options.remoteRsyncBin = this.expectPath(remoteRsyncNode, `${path}.remoteRsyncBin`, true, "remote");
        }
        return options;
    }

    /** Validate an exclude-pattern array. */
    private validateExclude(node: JsoncNode, path: string): string[] {
        if (node.kind !== "array") {
            this.fail(node, path, "expected an array of strings");
        }
        const arrayNode: JsoncArrayNode = node;
        return arrayNode.items.map((item, index) => {
            const pattern = this.expectString(item, `${path}[${index}]`);
            if (/[\0\n\r]/.test(pattern)) {
                this.fail(item, `${path}[${index}]`, "exclude pattern may not contain NUL, newline or carriage return characters (`Icon?` is for the `Icon` file of a Mac folder)");
            }
            if (pattern === "- " || pattern === "+ ") {
                this.fail(item, `${path}[${index}]`, `"${pattern}" has no pattern behind it, and rsync refuses that`);
            }
            // One right behind the sign gets a warning with what to write.
            if (!/^[+-]$/.test(pattern.charAt(0)) || !STRAY.test(pattern.charAt(1))) {
                this.warnStray(path, pattern);
            }
            return pattern;
        });
    }

    /** Validate one target object. */
    private validateTarget(node: JsoncNode, path: string): TargetConfig {
        const obj = this.expectObject(node, path);
        this.rejectUnknownKeys(obj, path, [
            "mode",
            "direction",
            "remote",
            "source",
            "destination",
            "exclude",
            "schedule",
            "retention",
            "retry",
            "minFree",
            "rsync",
            "jail",
            "enabled",
        ]);
        // `mode` is required with NO default, unlike every other optional knob:
        // "snapshot" keeps every previous version, "mirror" overwrites and
        // deletes in place, and a config that forgot to say which one it wants
        // must not be resolved into either by silence.
        for (const required of ["mode", "direction", "remote", "source", "destination"]) {
            if (!obj.entries.has(required)) {
                this.fail(obj, `${path}.${required}`, "required field missing");
            }
        }
        // Which of the two paths is on this machine follows from `direction`,
        // so it is read first: a push reads a local source and writes a remote
        // destination, a pull the other way round. That is also what decides
        // whether `~` in each is ours to expand.
        const direction = this.expectEnum(obj.entries.get("direction")!, `${path}.direction`, ["pull", "push"] as const);
        const target: TargetConfig = {
            mode: this.expectEnum(obj.entries.get("mode")!, `${path}.mode`, ["snapshot", "mirror"] as const),
            direction,
            remote: this.expectString(obj.entries.get("remote")!, `${path}.remote`),
            source: this.expectPath(obj.entries.get("source")!, `${path}.source`, false, direction === "push" ? "local" : "remote"),
            destination: this.expectPath(
                obj.entries.get("destination")!,
                `${path}.destination`,
                false,
                direction === "push" ? "remote" : "local",
            ),
        };
        // Cross-field rule: a PUSH destination becomes $ROOT inside the archive
        // host's forced command, whose `set -- $CMD` word-splits the remote
        // command - and real rsync backslash-escapes a space in the path it
        // sends. Every rsync through the jail is then rejected while the
        // lifecycle commands still succeed, so the config validates, `backupkit
        // check` reports OK, and no backup ever completes. With the jail
        // disabled the remote LOGIN SHELL word-splits the same command string,
        // so the restriction holds for every push target, jailed or not. A PULL
        // destination is purely local and works fine with spaces.
        if (target.direction === "push" && /[\s'"]/.test(target.destination)) {
            this.fail(
                obj.entries.get("destination")!,
                `${path}.destination`,
                "a push destination may not contain whitespace or quote characters - the remote command " +
                    "layer (the jail's parser, or the login shell when the jail is disabled) word-splits it",
            );
        }
        const excludeNode = obj.entries.get("exclude");
        if (excludeNode !== undefined) {
            target.exclude = this.validateExclude(excludeNode, `${path}.exclude`);
            const source = target.source.replace(/\/+$/, "");
            for (const [index, pattern] of target.exclude.entries()) {
                // As in a .gitignore. rsync takes it for a name, and nobody heard that the file was in no backup.
                const name = pattern.slice(1).replace(/^[\s\p{Cf}]+/u, "");
                const [, sign, bare] = /^([+-] )?(.*)$/s.exec(pattern) as RegExpExecArray;
                /** A path as rsync sees it, inside the source, or null when it is written as one already. */
                const within = (path: string): string | null =>
                    source !== "" && path.startsWith(`${source}/`) ? path.slice(source.length) : /^[.~]\/./.test(path) ? path.slice(1) : null;
                // "a//b" as well: no path has that.
                const single = /^[!+-]/.test(bare) ? bare : bare.replace(/\/{2,}/g, "/");
                const inside = within(single) ?? (single === bare ? null : single);
                const quoted = (patterns: string[]): string => patterns.map((one) => JSON.stringify(one)).join(", ");
                if (pattern === "!" && index > 0) {
                    this.warnings.push(`${path}.exclude: "!" cancels every pattern before it`);
                } else if (pattern.startsWith("!") && name !== "" && target.exclude.length > 1) {
                    // The other ones as what they are meant to be: a folder that is let in for one of them needs nothing more.
                    const others = target.exclude.filter((one) => one !== pattern).map((one) => one.replace(/^!(?=.)/, "+ "));
                    const kept = (within(name) ?? name).replace(/\/{2,}/g, "/");
                    const isAll = /^[.~]?\/$/.test(kept);
                    const shut = isAll ? null : shutOut(kept, others, others);
                    // A folder without what is in it is not what somebody means who has "*.log" as well. And nothing takes back all.
                    const write = shut?.write ?? (isAll ? [] : [`+ ${kept}${kept.endsWith("/") ? "***" : ""}`]);
                    // Nobody knows where a name without a path is: with "uploads/" in the list, "+ customers.db" kept nothing of what is in there.
                    // So one that is about something else than this name is named. Not "*.log", which is hardly ever a folder.
                    const bareName = kept.replace(/^(\/?\*\*\/)+/, "");
                    const isPath = /[^/]\/[^/]/.test(bareName);
                    const closers = isAll || isPath || bareName.startsWith("/") ? [] : others.filter((one) => !/^!$|^\+ |^(- )?\*\.\w+$|[[\\]/.test(one) && shutOut(bareName, [one], [one]) === null);
                    const closing = closers.find((one) => one.endsWith("/")) ?? closers[0];
                    // Nothing is known of what patterns with `[ ]` leave out, nor which folder a `*` above it stands for: the list that this came
                    // with kept nothing either, and was not warned about.
                    const isOdd = shut === null && isPath && (/[*?][^/]*\/[^/]/.test(kept) || [kept, ...others].some((one) => /[[\\]/.test(one)));
                    const elsewhere = closing === undefined ? "" : `, and for one in a folder that ${quoted([closing])} leaves out its whole path, as in ${quoted([`+ folder/${bareName}`])}`;
                    this.warnings.push(
                        `${path}.exclude: "${pattern}" takes nothing back from the other patterns, and only excludes what is called that` +
                            (isOdd
                                ? ` - an exception is written with a "+ " and goes before the pattern that leaves it out, and every folder above it has to be let in as well`
                                : write.length === 0 ? "" : ` - to keep "${kept}" in the backup, write ${quoted(write)} ${shut === null ? "at the start of the list" : `right before ${quoted([shut.at])}`} instead${name.startsWith("~/") ? " when the source is that home folder" : elsewhere}`) +
                            ` (if that is the name, write ${quoted([`- ${pattern}`])})`,
                    );
                } else if (/^[+-][^ ]/.test(pattern) && (target.exclude.length > 1 || STRAY.test(pattern[1]))) {
                    this.warnings.push(
                        `${path}.exclude: "${pattern}" has ${/[\s\p{Cf}]/u.test(pattern[1]) ? `${invisible(pattern[1])}, and ` : ""}no space after the "${pattern[0]}", so it only excludes what is called that - write ${quoted([`${pattern[0]} ${name}`])}` +
                            ` (if that is the name, write ${quoted([`- ${pattern}`])})`,
                    );
                } else if (/^[+-] \s+\S/.test(pattern)) {
                    this.warnings.push(
                        `${path}.exclude: "${pattern}" has more than one space after the "${pattern[0]}", so it is about a name that begins with a space - write ${quoted([`${pattern[0]} ${name}`])}`,
                    );
                } else if (pattern.startsWith("+ ") && inside === null) {
                    const shut = shutOut(bare, target.exclude.slice(0, index), target.exclude);
                    if (shut !== null) {
                        const kept = pattern.endsWith("/")
                            ? `the folder, but "${shut.by}" leaves out ${shut.by.endsWith("/") ? "the folders in it" : "what is in it"}`
                            : pattern.endsWith("/*")
                              ? `what is directly in the folder, but "${shut.by}" leaves out what is in the folders there`
                              : `a file of that name, but ${shut.by.endsWith("/") ? "of a folder only the files directly in it" : "a folder only without what is in it"}, because "${shut.by}" leaves ${shut.by.endsWith("/") ? "out the folders there" : "that out"}`;
                        this.warnings.push(
                            shut.emptied
                                ? `${path}.exclude: "${pattern}" keeps ${kept} - to keep that as well, add ${quoted(shut.write)} right before ${quoted([shut.at])}`
                                : `${path}.exclude: "${pattern}" keeps ${shut.folder === "**" ? "nothing that is in a folder" : shut.folder === null && shut.by.endsWith("/") && !pattern.endsWith("/") ? "no folder" : "nothing"}, because "${shut.by}" ` +
                                  (shut.folder === "**"
                                      ? "leaves out every folder, and nothing in those is looked at"
                                      : shut.folder === null ? "comes before it, and the first pattern that matches decides" : `leaves out the folder "${shut.folder}", and nothing in it is looked at`) +
                                  (shut.write.length === 0 ? "" : ` - write ${quoted(shut.write)} right before ${quoted([shut.at])} instead`),
                        );
                    }
                }
                if (inside !== null) {
                    this.warnings.push(
                        `${path}.exclude: "${pattern}" ${sign === "+ " ? "keeps" : "excludes"} nothing, because ${within(single) === null ? "no path has two slashes in a row" : "a pattern is compared with the path inside the source"} - write ${quoted([`${sign ?? ""}${inside}`])}` +
                            (bare.startsWith("~") ? " when the source is that home folder" : ""),
                    );
                }
                if (/^[ \t]|[ \t]$/.test(bare) && !/^[+-] [ \t]/.test(pattern)) {
                    this.warnings.push(
                        `${path}.exclude: "${pattern}" ${/^[ \t]/.test(bare) ? "begins" : "ends"} with a space, so it is only about what is called that - write ${quoted([`${sign ?? ""}${bare.trim()}`])}` +
                            ` (if that is the name, write ${quoted([`${sign ?? ""}${bare.replace(/^[ \t]+|[ \t]+$/g, (spaces) => "?".repeat(spaces.length))}`])})`,
                    );
                }
            }
            // Those are done with. A "!" would cancel the ones that backupkit puts in front as well: what it had left out was saved then.
            target.exclude = target.exclude.slice(target.exclude.lastIndexOf("!") + 1);
        }
        const scheduleNode = obj.entries.get("schedule");
        if (scheduleNode !== undefined) {
            target.schedule = this.validateSchedule(scheduleNode, `${path}.schedule`);
        }
        const retentionNode = obj.entries.get("retention");
        if (retentionNode !== undefined) {
            // Rejected, never ignored: a mirror keeps exactly one copy, so a
            // retention block on it describes history that will never exist -
            // and silently dropping it would read as "my snapshots are kept
            // for a year" to whoever wrote it.
            if (target.mode === "mirror") {
                this.fail(
                    retentionNode,
                    `${path}.retention`,
                    'retention is only valid on a "snapshot" target - a mirror keeps no history to prune',
                );
            }
            if (retentionNode.kind === "boolean" && !retentionNode.value) {
                target.retention = false;
            } else if (retentionNode.kind === "boolean") {
                this.fail(retentionNode, `${path}.retention`, "expected a retention object or false");
            } else {
                target.retention = this.validateRetention(retentionNode, `${path}.retention`);
            }
        }
        const retryNode = obj.entries.get("retry");
        if (retryNode !== undefined) {
            const retryObj = this.expectObject(retryNode, `${path}.retry`);
            this.rejectUnknownKeys(retryObj, `${path}.retry`, ["attempts"]);
            const attemptsNode = retryObj.entries.get("attempts");
            target.retry = {};
            if (attemptsNode !== undefined) {
                target.retry.attempts = this.expectInt(
                    attemptsNode,
                    `${path}.retry.attempts`,
                    1,
                    10,
                    "expected an integer between 1 and 10",
                );
            }
        }
        const minFreeNode = obj.entries.get("minFree");
        if (minFreeNode !== undefined) {
            // The disk guard's premise is a destination that GROWS by one
            // snapshot per run; a mirror replaces its tree in place and frees
            // as much as it writes, so the floor has nothing to protect.
            if (target.mode === "mirror") {
                this.fail(
                    minFreeNode,
                    `${path}.minFree`,
                    'minFree is only valid on a "snapshot" target - a mirror replaces its destination in place ' +
                        "rather than adding a snapshot to it",
                );
            }
            if (minFreeNode.kind === "boolean" && !minFreeNode.value) {
                target.minFree = false;
            } else {
                const minFree = this.expectString(minFreeNode, `${path}.minFree`);
                if (parseMinFree(minFree) === null) {
                    this.fail(
                        minFreeNode,
                        `${path}.minFree`,
                        'minFree must be "N%" (0-50) or an absolute size like "10G"/"500M", or false',
                    );
                }
                target.minFree = minFree;
            }
        }
        const rsyncNode = obj.entries.get("rsync");
        if (rsyncNode !== undefined) {
            const rsyncOptions: NonNullable<TargetConfig["rsync"]> =
                this.validateRsyncOptions(rsyncNode, `${path}.rsync`) ?? {};
            target.rsync = rsyncOptions;
            if (target.direction === "push" && rsyncOptions.remoteRsyncBin !== undefined) {
                const remoteRsyncNode = (rsyncNode.kind === "object"
                    ? rsyncNode.entries.get("remoteRsyncBin")
                    : undefined) ?? rsyncNode;
                this.fail(
                    remoteRsyncNode,
                    `${path}.rsync.remoteRsyncBin`,
                    "remoteRsyncBin is not allowed on a push target - the archive host's forced " +
                        "command fixes the remote rsync binary; set it on the jail account's PATH instead",
                );
            }
        }
        const jailNode = obj.entries.get("jail");
        if (jailNode !== undefined) {
            if (target.direction === "pull") {
                this.fail(
                    jailNode,
                    `${path}.jail`,
                    "jail is only valid on a push target - pull mode keeps every credential local and has no jail",
                );
            }
            target.jail = this.expectBool(jailNode, `${path}.jail`);
        }
        // The same trap, and `check` said that all is well here too: rsync puts a backslash before these, and the jail lets
        // none through. An rsync without a jail does not double the last one of a path, and wrote into the folder without it.
        const signs = (target.jail ?? true) ? ESCAPED_BY_RSYNC : /\\$/;
        if (target.direction === "push" && signs.test(target.destination)) {
            this.fail(
                obj.entries.get("destination")!,
                `${path}.destination`,
                (target.jail ?? true)
                    ? "the jail lets no path through with one of \\ ! # $ & ; | < > ( ) { } ` in it, so no backup would ever arrive - give that folder on the server another name"
                    : "a push destination may not end in a backslash - rsync would write to the folder without it",
            );
        }
        // Cross-field rule: a JAILED push cannot be a mirror, and this has to be
        // refused here or it fails as a mystery at run time. The jail's forced
        // command pins every rsync destination to `$ROOT/<snap>.partial` - that
        // pin is precisely what makes the `--delete --force` it also permits
        // harmless, since a delete can then only reach inside the scratch
        // partial of the run in flight. A mirror writes `$ROOT` ITSELF, so the
        // jail rejects its every transfer; and it could not safely be taught to
        // accept one, because "delete anything under $ROOT the sender no longer
        // has" is the exact command the jail exists to refuse.
        //
        // So a push mirror is an unjailed key by construction, and it must SAY so:
        // `jail` defaults to true on push, and silently flipping that default for
        // a mirror would downgrade the archive host's protection without the
        // operator ever writing it down.
        if (target.mode === "mirror" && target.direction === "push" && (target.jail ?? true)) {
            this.fail(
                jailNode ?? obj,
                `${path}.jail`,
                'a "mirror" push cannot be jailed - the jail pins every transfer under ' +
                    "<destination>/<snapshot>.partial, and a mirror writes the destination itself. " +
                    'Fix: use "mode": "snapshot", or mirror the other way with "direction": "pull", or ' +
                    'set "jail": false to accept that this key has whatever access the server grants it',
            );
        }
        const enabledNode = obj.entries.get("enabled");
        if (enabledNode !== undefined) {
            target.enabled = this.expectBool(enabledNode, `${path}.enabled`);
        }
        return target;
    }

    /**
     * Cross-field rule: no target's write root may equal or nest inside
     * another's within the same storage location (local for pull, the account
     * on the server for push). The write root is the target's `destination` in
     * BOTH modes - a snapshot target owns its destination outright (its
     * snapshots are the directories in it) exactly as a mirror does.
     *
     * This compares how the paths are WRITTEN. One folder can be written in two
     * ways (a symlink, upper and lower case), which only the disk can tell:
     * `checkPlace` and, for a push, `checkServerPlace` in the engine ask it
     * whenever a destination is opened.
     *
     * That makes SHARING one destination between two snapshot targets an error
     * rather than the normal arrangement it used to be, and this is the rule
     * that says so. It has to: with no target-name level left to separate them,
     * two targets pointed at one destination would interleave their snapshots
     * in a single directory, where each one's retention prunes the other's
     * history and `--link-dest` hardlinks against a base from the wrong source.
     *
     * Mirrors are why this rule is also load-bearing against data loss: a mirror
     * transfers with `--delete --force`, so a mirror whose destination CONTAINS
     * another target's archive deletes that archive on its first run - the one
     * config mistake in this file that destroys data rather than failing.
     */
    private checkSnapshotRoots(
        targets: ValidatedTarget[],
        remotes: { name: string; remote: RemoteConfig }[],
        nodes: Map<string, JsoncNode>,
    ): void {
        /**
         * Where a push goes: the account, not the short name in the config, or
         * two remotes for one server hide the collision. Not the host alone:
         * sub-accounts of one storage server each see a "/" of their own.
         */
        const account = (name: string): string => {
            const { remote } = remotes.find((entry) => entry.name === name)!;
            return "alias" in remote ? `alias:${remote.alias}` : `${remote.user}@${remote.host.toLowerCase()}:${remote.port ?? 22}`;
        };
        const roots: { name: string; scope: string; root: string }[] = targets.map(({ name, target }) => ({
            name,
            scope: target.direction === "pull" ? "local" : account(target.remote),
            root: normalizePath(target.destination),
        }));
        for (let i = 0; i < roots.length; i += 1) {
            for (let j = 0; j < i; j += 1) {
                const a = roots[j];
                const b = roots[i];
                if (a.scope !== b.scope) {
                    continue;
                }
                const [inA, inB] = [a, b].map(({ root }) => (root === "/" ? root : `${root}/`));
                const nested = a.root === b.root || a.root.startsWith(inB) || b.root.startsWith(inA);
                if (nested) {
                    const node = nodes.get(b.name)!;
                    // An EQUAL pair is the shape an upgraded pre-2.0 config
                    // lands in - two targets that used to share one archive
                    // root and were kept apart by a target-name level that no
                    // longer exists - so it names the exact fix rather than
                    // just the collision.
                    this.fail(
                        node,
                        `targets.${b.name}.destination`,
                        a.root === b.root
                            ? `destination ${b.root} is also targets.${a.name}'s destination - a destination holds ONE target's ` +
                                  `backup, so give each its own directory (e.g. ${b.root}/${b.name} and ${a.root}/${a.name})`
                            : `write root ${b.root} collides with targets.${a.name}'s write root ${a.root} - choose a distinct destination`,
                    );
                }
            }
        }
    }

    /**
     * Cross-field rule: a `restrictedShell` remote cannot serve a JAILED push
     * target. The jail's grammar matches the single-quoted lifecycle commands
     * (`'mkdir' '-p' '--' '...'`), while a restricted shell is sent bare words -
     * so every mkdir/mv/rm is answered with a bare `backupkit-remote: rejected`
     * while rsync itself keeps working, which reads as a mystery failure rather
     * than a misconfiguration. `jail` defaults to true on push, so the pair has
     * to be refused here or it fails silently at run time.
     */
    private checkRestrictedShellJail(
        targets: ValidatedTarget[],
        remotes: { name: string; remote: RemoteConfig }[],
        nodes: Map<string, JsoncNode>,
    ): void {
        const restricted = new Set(
            remotes.filter(({ remote }) => remote.restrictedShell === true).map(({ name }) => name),
        );
        for (const { name, target } of targets) {
            if (target.direction !== "push" || !restricted.has(target.remote)) {
                continue;
            }
            // Such a shell takes the backslash for a part of the name. With a jail this is refused already.
            if (ESCAPED_BY_RSYNC.test(target.destination)) {
                this.fail(
                    nodes.get(name)!,
                    `targets.${name}.destination`,
                    `remote "${target.remote}" sets restrictedShell, and rsync would write to another folder there because of ` +
                        "a \\ ! # $ & ; | < > ( ) { } or ` in this path - give that folder on the server another name",
                );
            }
            if (target.jail !== false) {
                this.fail(
                    nodes.get(name)!,
                    `targets.${name}.jail`,
                    `remote "${target.remote}" sets restrictedShell, whose bare-word commands the jail's ` +
                        'quoted grammar rejects - set "jail": false on this target, or drop restrictedShell',
                );
            }
        }
    }

    /** Validate the whole document. */
    validate(root: JsoncNode): ValidatedConfig {
        const obj = this.expectObject(root, "config");
        this.rejectUnknownKeys(obj, "", [
            "name",
            "remotes",
            "targets",
            "retention",
            "stateDir",
            "logging",
            "rsyncBin",
            "sshBin",
        ]);
        const result: ValidatedConfig = { remotes: [], targets: [], homePaths: this.homePaths, warnings: this.warnings };

        const nameNode = obj.entries.get("name");
        if (nameNode !== undefined) {
            const name = this.expectString(nameNode, "name");
            if (name.length === 0 || /[\0\n\r]/.test(name)) {
                this.fail(nameNode, "name", "must be a non-empty single-line string");
            }
            result.name = name;
        }

        const remotesNode = obj.entries.get("remotes");
        if (remotesNode === undefined) {
            this.fail(obj, "remotes", "required field missing");
        }
        const remotesObj = this.expectObject(remotesNode, "remotes");
        if (remotesObj.entries.size === 0) {
            this.fail(remotesObj, "remotes", "at least one remote is required");
        }
        for (const [key, valueNode] of remotesObj.entries) {
            this.checkName(valueNode, `remotes.${key}`, key);
            result.remotes.push({ name: key, remote: this.validateRemote(valueNode, `remotes.${key}`) });
        }

        const targetsNode = obj.entries.get("targets");
        if (targetsNode === undefined) {
            this.fail(obj, "targets", "required field missing");
        }
        const targetsObj = this.expectObject(targetsNode, "targets");
        if (targetsObj.entries.size === 0) {
            this.fail(targetsObj, "targets", "at least one target is required");
        }
        const targetNodes = new Map<string, JsoncNode>();
        for (const [key, valueNode] of targetsObj.entries) {
            this.checkName(valueNode, `targets.${key}`, key);
            const target = this.validateTarget(valueNode, `targets.${key}`);
            const remoteNames = result.remotes.map((entry) => entry.name);
            if (!remoteNames.includes(target.remote)) {
                const remoteNode = this.expectObject(valueNode, `targets.${key}`).entries.get("remote")!;
                this.fail(
                    remoteNode,
                    `targets.${key}.remote`,
                    `unknown remote "${target.remote}" - configured remotes: ${remoteNames.join(", ")}`,
                );
            }
            result.targets.push({ name: key, target });
            targetNodes.set(key, valueNode);
        }
        this.checkSnapshotRoots(result.targets, result.remotes, targetNodes);
        this.checkRestrictedShellJail(result.targets, result.remotes, targetNodes);

        const retentionNode = obj.entries.get("retention");
        if (retentionNode !== undefined) {
            result.retention = this.validateRetention(retentionNode, "retention");
        }
        const stateDirNode = obj.entries.get("stateDir");
        if (stateDirNode !== undefined) {
            result.stateDir = this.expectPath(stateDirNode, "stateDir", false, "local");
        }
        const loggingNode = obj.entries.get("logging");
        if (loggingNode !== undefined) {
            const loggingObj = this.expectObject(loggingNode, "logging");
            this.rejectUnknownKeys(loggingObj, "logging", ["level", "file"]);
            result.logging = {};
            const levelNode = loggingObj.entries.get("level");
            if (levelNode !== undefined) {
                result.logging.level = this.expectEnum(levelNode, "logging.level", LOG_LEVELS);
            }
            const fileNode = loggingObj.entries.get("file");
            if (fileNode !== undefined) {
                result.logging.file = this.expectPath(fileNode, "logging.file", false, "local");
            }
        }
        const rsyncBinNode = obj.entries.get("rsyncBin");
        if (rsyncBinNode !== undefined) {
            result.rsyncBin = this.expectPath(rsyncBinNode, "rsyncBin", true, "local");
        }
        const sshBinNode = obj.entries.get("sshBin");
        if (sshBinNode !== undefined) {
            result.sshBin = this.expectPath(sshBinNode, "sshBin", true, "local");
        }

        const referenced = new Set(result.targets.map((entry) => entry.target.remote));
        for (const { name } of result.remotes) {
            if (!referenced.has(name)) {
                this.warnings.push(`remote "${name}" is not referenced by any target`);
            }
        }
        return result;
    }
}

/**
 * Validate a parsed JSONC document as a backupkit config. Fails on the first
 * violation with a `<file>:<line>: <dotted.path>: <problem>` ConfigError - the
 * file being the one the offending NODE was parsed from, which after an
 * `include` is not necessarily the config the command named;
 * collects non-fatal findings as warnings on the returned object.
 */
export function validateConfig(root: JsoncNode, home: string): ValidatedConfig {
    return new Validator(home).validate(root);
}
