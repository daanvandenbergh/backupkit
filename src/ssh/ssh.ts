/**
 * The single source of ssh options and the single remote-command runner.
 * `sshArgs` is the only place in the codebase that emits `-o` options
 * (security invariant 14); `runRemote` is the only way a remote command is
 * executed (quoted by the single quoter, classified by the single classifier,
 * wrapped in the control-path transient retry).
 */

import { exec, minimalEnv, type ExecResult } from "../exec/exec.js";
import { describeError, SshError } from "../shared/errors.js";
import { formatDuration } from "../shared/format.js";
import type { Logger } from "../shared/logger.js";
import { CONTROL_RETRY_POLICY, withTransientRetry, type RetryPolicy } from "../shared/retry.js";
import { sanitize } from "../shared/sanitize.js";
import type { ResolvedRemote } from "../shared/types.js";
import {
    describeTransientSshStderr,
    isPermanentSshStderr,
    matchPermanentSshPattern,
    offendingKey,
    SSH_NO_ANSWER_MESSAGE,
    SSH_TOO_SLOW_MESSAGE,
    sshStderrTail,
} from "./classify.js";
import { diagnoseAliasAuth, isMissingKey } from "./internal/keydiag.js";
import { bareShellArg, quoteShellArg } from "./internal/quote.js";

export { isBareWord } from "./internal/quote.js";

/**
 * Invocation context deciding the StrictHostKeyChecking policy: "unattended"
 * (run/daemon, any non-TTY invocation) pins strictly; "interactive" (`check`
 * on a TTY) allows TOFU via accept-new while a human watches. There is no
 * third value - `StrictHostKeyChecking=no` is unrepresentable.
 */
export type SshContext = "unattended" | "interactive";

/** After how many seconds without an answer ssh gives up on a host. */
const CONNECT_TIMEOUT_S = 15;

/**
 * Build the complete ssh option argv for one remote (spec section 4) - the
 * SINGLE source of ssh options; no other module adds `-o` options.
 *
 * Explicit remotes carry the full set: the no-hang baseline, the contextual
 * StrictHostKeyChecking, the dedicated known_hosts file, IdentitiesOnly,
 * PreferredAuthentications=publickey, `-p <port>` and `-i <identityFile>`.
 * And they go past two lines that people have under `Host *`: `IdentityAgent`,
 * as 1Password tells them to write, wins over SSH_AUTH_SOCK, so ssh asked an
 * agent that does not have the unlocked key, and every run failed; and with a
 * `ControlPath` `check` went through a connection that somebody had opened with
 * another key, and said "ready" of a key that the server refuses.
 *
 * Alias remotes carry exactly the non-negotiable baseline plus the contextual
 * StrictHostKeyChecking and LogLevel=ERROR - NO identity, port, or
 * known_hosts options: those are the ssh_config entry's business. The
 * injected `-o` options win over any ssh_config setting by OpenSSH's own
 * precedence rules, so the no-hang and host-key guarantees survive a lax
 * user config.
 *
 * The baseline also pins the forwarding options OFF for BOTH remote kinds and
 * for the rsync `-e` transport that reuses these tokens. ssh reads
 * ~/.ssh/config for every remote kind, so a `Host * / ForwardAgent yes` line
 * would forward backupkit's own agent - which holds the archive private key,
 * added with no lifetime and no confirmation - into whatever host backupkit
 * dials, including a possibly compromised pull source. ForwardAgent=no,
 * ForwardX11=no and ForwardX11Trusted=no override that config by ssh's
 * first-value-wins precedence, and backupkit needs none of the three.
 */
export function sshArgs(remote: ResolvedRemote, context: SshContext): string[] {
    const strict = context === "interactive" ? "accept-new" : "yes";
    const baseline = [
        "-o", "BatchMode=yes",
        "-o", `ConnectTimeout=${CONNECT_TIMEOUT_S}`,
        "-o", "ServerAliveInterval=15",
        "-o", "ServerAliveCountMax=4",
        "-o", `StrictHostKeyChecking=${strict}`,
        "-o", "ForwardAgent=no",
        "-o", "ForwardX11=no",
        "-o", "ForwardX11Trusted=no",
    ];
    if (remote.kind === "alias") {
        return [...baseline, "-o", "LogLevel=ERROR"];
    }
    return [
        ...baseline,
        "-o", `UserKnownHostsFile=${remote.knownHostsFile}`,
        "-o", "IdentitiesOnly=yes",
        "-o", "IdentityAgent=SSH_AUTH_SOCK",
        "-o", "ControlPath=none",
        "-o", "PreferredAuthentications=publickey",
        "-o", "LogLevel=ERROR",
        "-p", String(remote.port),
        "-i", remote.identityFile,
    ];
}

/**
 * The destination token ssh receives: `user@host` for explicit remotes, the
 * bare alias for alias remotes (its charset excludes every character that
 * could confuse option parsing or host:path splitting).
 */
export function sshDestination(remote: ResolvedRemote): string {
    return remote.kind === "alias" ? remote.alias : `${remote.user}@${remote.host}`;
}

/** Options for one `runRemote` invocation. */
export interface RunRemoteOptions {
    /** Absolute path (or PATH-resolvable name) of the local ssh binary. */
    sshBin: string;
    /** Invocation context deciding the StrictHostKeyChecking policy. */
    context: SshContext;
    /** Logger for the retry helper's per-attempt warnings. */
    log: Logger;
    /**
     * SSH_AUTH_SOCK for the spawned ssh, or null to spawn without one.
     * Explicit remotes: the backupkit agent socket. Alias remotes: the
     * inherited process value verbatim (the user's own agent setup is
     * authoritative), or null when the environment has none.
     */
    authSock: string | null;
    /** Kill the ssh child after this many milliseconds. Default 60000. */
    timeoutMs?: number;
    /** Complete base child environment (default `minimalEnv()`); SSH_AUTH_SOCK is layered on top per `authSock`. */
    env?: Record<string, string>;
    /** Retry policy override for tests ONLY - production callers always use the control policy. */
    retryPolicy?: RetryPolicy;
    /**
     * Graceful-shutdown signal. On abort the ssh child is SIGTERMed (then
     * SIGKILLed by exec/ if it lingers), no further retry attempt starts, and
     * any pending backoff wakes immediately - so a stop is bounded by the
     * child's own death, not by this call's 60 s timeout times its attempts.
     * The service unit's `TimeoutStopSec` is unmeetable without this.
     */
    signal?: AbortSignal;
}

/** How the message for a host key that is not in known_hosts goes on after the name of the server. */
const NOT_PINNED = "'s host key is not pinned yet";

/**
 * The actionable failure message for an ssh transport error, shaped by the
 * matched permanent pattern (spec section 4's messages) or the transient
 * default. `tail` must already be sanitized.
 *
 * ONE SHORT SENTENCE, then `Fix: <command>` when there is a command. These are
 * read off a terminal by someone who wants to know what to type next; the
 * paragraph explaining why `ssh <alias>` works by hand while an unattended run
 * cannot is true and belongs in the docs, not on the failure line.
 *
 * An alias auth-failure additionally asks `diagnoseAliasAuth` for the CAUSE -
 * "authentication failed" is a symptom, and the usual cause is a
 * passphrase-protected ssh_config key that no reachable agent holds. The
 * diagnosis is best-effort and never throws; when it cannot establish a cause
 * the generic message stands.
 */
async function sshFailureMessage(
    remote: ResolvedRemote,
    tail: string,
    options: { sshBin: string; env: Record<string, string> },
): Promise<string> {
    const dest = sshDestination(remote);
    const pattern = matchPermanentSshPattern(tail);
    if (pattern === "auth-failure") {
        if (remote.kind === "alias") {
            const cause = await diagnoseAliasAuth(remote.alias, { sshBin: options.sshBin, env: options.env });
            if (cause !== null) {
                return cause;
            }
            const euid = process.geteuid?.() ?? process.getuid?.() ?? -1;
            return (
                `${dest} refused backupkit's SSH key (backupkit does not manage keys for ssh_config aliases). ` +
                `Fix: make "ssh ${dest}" work with no prompt as uid ${euid}`
            );
        }
        // Not "ssh-copy-id": for a push that gives the key a whole shell on the
        // archive server, which the line `check` prints does not.
        return (
            `${dest} refused the SSH key ${remote.identityFile}. Fix: authorize ${remote.identityFile}.pub for ${remote.user} on ` +
            "that server (in authorized_keys) - for a push target, with the line that backupkit check prints"
        );
    }
    if (pattern === "host-key-verification") {
        return `${dest}${NOT_PINNED}. Fix: run backupkit check in a terminal to pin it`;
    }
    if (pattern === "host-key-changed") {
        const known = offendingKey(tail);
        const file = remote.kind === "alias" ? "your known_hosts" : remote.knownHostsFile;
        const where = known === null ? `its old key from ${file}` : `line ${known.line} of ${known.file}`;
        return (
            `${dest}'s host key CHANGED - this can be a man-in-the-middle. Fix: find out from the server itself whether it ` +
            `has a new key. If it has, delete ${where} by hand, then run backupkit check in a terminal to pin the new one`
        );
    }
    const cause = describeTransientSshStderr(tail);
    if (cause !== null) {
        return `${dest}: ${cause} (ssh said: ${tail})`;
    }
    if (tail !== "") {
        return `${dest}: ssh failed (ssh said: ${tail})`;
    }
    // At LogLevel=ERROR ssh says nothing when the two sides have no algorithm
    // in common, or when a connection that was up goes dead. "The host is
    // offline" was a guess, and wrong about a server that had just answered.
    const by = remote.kind === "alias" ? "" : ` -p ${remote.port} -i ${remote.identityFile} -o IdentitiesOnly=yes -o IdentityAgent=SSH_AUTH_SOCK -o ControlPath=none -o UserKnownHostsFile=${remote.knownHostsFile}`;
    return `${dest}: ssh failed and did not say why. To see why, run: ${options.sshBin} -v${by} ${dest}`;
}

/**
 * Whether `error` was about the key of an alias that no ssh-agent held, and that
 * is over: somebody has done the `ssh-add` it asks for. Looks on this machine
 * only, so it can be asked often. A server that is sent a wrong key again and
 * again may shut this machine out.
 */
export async function isKeyBack(
    remote: ResolvedRemote,
    error: string,
    options: Pick<RunRemoteOptions, "sshBin" | "authSock" | "env">,
): Promise<boolean> {
    if (remote.kind !== "alias" || !isMissingKey(error)) {
        return false;
    }
    const env = { ...(options.env ?? minimalEnv()), ...(options.authSock === null ? {} : { SSH_AUTH_SOCK: options.authSock }) };
    return (await diagnoseAliasAuth(remote.alias, { sshBin: options.sshBin, env })) === null;
}

/**
 * Run one command on a remote host: every argv element passed through the
 * single quoter - `quoteShellArg`, or `bareShellArg` when the remote declares
 * `restrictedShell` (an appliance shell that does not parse quotes and would
 * read `'mkdir'` as a command name; that quoter refuses anything that is not
 * already one inert word) - options from `sshArgs`, spawned through `exec/`, wrapped in the
 * control-path transient retry. Transport failures (exit 255, timeouts,
 * signals) throw `SshError` with `retriable` set by the permanent-pattern
 * classifier; any other exit - including a non-zero exit of the REMOTE
 * command itself - resolves with the ExecResult for the caller to judge.
 * Never wrap a lock-acquire `mkdir`'s EEXIST semantics in extra retries here:
 * those resolve normally (the remote exit code is not 255) and are therefore
 * never retried by this function.
 */
export async function runRemote(
    remote: ResolvedRemote,
    argv: readonly string[],
    options: RunRemoteOptions,
): Promise<ExecResult> {
    const command = argv.map(remote.restrictedShell ? bareShellArg : quoteShellArg).join(" ");
    const fullArgs = [...sshArgs(remote, options.context), sshDestination(remote), command];
    const env: Record<string, string> = { ...(options.env ?? minimalEnv()) };
    if (options.authSock !== null) {
        env.SSH_AUTH_SOCK = options.authSock;
    }
    const policy = options.retryPolicy ?? CONTROL_RETRY_POLICY;
    const dest = sshDestination(remote);
    return withTransientRetry(
        async () => {
            const result = await exec(options.sshBin, fullArgs, {
                env,
                timeoutMs: options.timeoutMs ?? 60_000,
                signal: options.signal,
            });
            if (result.timedOut) {
                const waitedMs = options.timeoutMs ?? 60_000;
                // By then ssh itself has said so when nobody was there to answer.
                const why = waitedMs > 1000 * CONNECT_TIMEOUT_S ? SSH_TOO_SLOW_MESSAGE : SSH_NO_ANSWER_MESSAGE;
                throw new SshError(`ssh ${dest} gave up after ${formatDuration(waitedMs)}: ${why}`, { retriable: true });
            }
            if (result.exitCode === null) {
                throw new SshError(`ssh ${dest} was killed by signal ${result.signal ?? "unknown"}`, {
                    retriable: true,
                });
            }
            if (result.exitCode === 255) {
                const tail = sshStderrTail(result.stderr);
                throw new SshError(await sshFailureMessage(remote, tail, { sshBin: options.sshBin, env }), {
                    retriable: !isPermanentSshStderr(tail),
                    noConnection: true,
                });
            }
            return result;
        },
        policy,
        options.log,
        `ssh ${remote.name}`,
        options.signal,
    );
}

/**
 * `runRemote` with a person at the terminal: a new host key is accepted, and
 * then the command runs again in the way of every backup. Only the second time
 * tells whether the key was saved. With `UserKnownHostsFile /dev/null` in
 * ssh_config it is not, so `check` passed and every backup after it failed.
 */
export async function runRemotePinning(
    remote: ResolvedRemote,
    argv: readonly string[],
    options: Omit<RunRemoteOptions, "context">,
): Promise<ExecResult> {
    await runRemote(remote, argv, { ...options, context: "interactive" });
    try {
        return await runRemote(remote, argv, { ...options, context: "unattended" });
    } catch (error) {
        if (!describeError(error).includes(NOT_PINNED)) {
            throw error;
        }
        const fix =
            remote.kind === "alias"
                ? `give Host ${remote.alias} in ssh_config a UserKnownHostsFile that is a real file, not /dev/null`
                : `make sure that you may write to ${remote.knownHostsFile}`;
        throw new SshError(
            `${sshDestination(remote)}'s host key was accepted, but ssh did not save it, so every backup would refuse this ` +
                `server. Fix: ${fix}, then run backupkit check in a terminal again`,
        );
    }
}

/** Options for one `resolveAlias` invocation. */
export interface ResolveAliasOptions {
    /** Absolute path (or PATH-resolvable name) of the local ssh binary. */
    sshBin: string;
    /** Complete child environment (default `minimalEnv()`). */
    env?: Record<string, string>;
    /** Kill the ssh child after this many milliseconds. Default 10000. */
    timeoutMs?: number;
}

/** What ssh will actually dial for an alias, per `ssh -G`. */
export interface AliasResolution {
    /** The resolved hostname. */
    hostname: string;
    /** The resolved ssh user. */
    user: string;
    /** The resolved port (validated all-digits), as printed. */
    port: string;
    /** True when ssh gets there through a jump host or proxy command, so this machine never dials `hostname` itself. */
    proxied: boolean;
}

/**
 * Resolve what ssh will really dial for a remote via `ssh -G` - purely local,
 * ssh prints its resolved configuration without connecting. Explicit remotes
 * too: ssh reads ~/.ssh/config for every kind (see `sshArgs`), so a `Host`
 * block can put a jump host in front of one of those as well.
 * `check` displays it and the reachability probe dials it.
 * Returns null on any failure - spawn error, non-zero exit, or unparseable
 * output - so a parse failure degrades to "could not resolve alias via
 * ssh -G" without failing the probe. Every value is sanitized before return.
 */
export async function resolveAlias(
    remote: ResolvedRemote,
    options: ResolveAliasOptions,
): Promise<AliasResolution | null> {
    let result: ExecResult;
    try {
        const port = remote.kind === "alias" ? [] : ["-p", String(remote.port)];
        result = await exec(options.sshBin, ["-G", ...port, sshDestination(remote)], {
            env: options.env ?? minimalEnv(),
            timeoutMs: options.timeoutMs ?? 10_000,
        });
    } catch {
        return null;
    }
    if (result.timedOut || result.exitCode !== 0) {
        return null;
    }
    const values: Partial<Record<"hostname" | "user" | "port", string>> = {};
    let proxied = false;
    for (const raw of result.stdout.split("\n")) {
        const line = sanitize(raw).trim();
        const space = line.indexOf(" ");
        if (space <= 0) {
            continue;
        }
        const key = line.slice(0, space);
        if ((key === "hostname" || key === "user" || key === "port") && values[key] === undefined) {
            values[key] = line.slice(space + 1).trim();
        }
        proxied ||= (key === "proxyjump" || key === "proxycommand") && line.slice(space + 1).trim() !== "none";
    }
    const { hostname, user, port } = values;
    if (hostname === undefined || user === undefined || port === undefined || !/^[0-9]+$/.test(port)) {
        return null;
    }
    return { hostname, user, port, proxied };
}
