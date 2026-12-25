/**
 * The persistent ssh-agent lifecycle and key priming - explicit remotes only
 * (spec section 4). backupkit runs its own agent at `<runtimeDir>/agent.sock`,
 * never the user's session agent. Alias remotes are never primed: the user's
 * ssh_config/agent arrangement is authoritative, and a config whose remotes
 * are all aliases starts no agent at all. Every tool call is bounded by a
 * timeout, except one that asks a person for a passphrase (the flow is
 * TTY-gated before spawning): they may take as long as they like, and
 * `AgentDeps.signal` ends it. So no code path can hang.
 */

import { createHash } from "node:crypto";
import { lstat, mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { exec, minimalEnv, type ExecResult } from "../exec/exec.js";
import { describeError, SshError } from "../shared/errors.js";
import type { Logger } from "../shared/logger.js";
import { sanitize } from "../shared/sanitize.js";
import type { ResolvedRemote } from "../shared/types.js";
import { askpassEnv } from "./internal/askpass.js";
import { needsPassphrase } from "./internal/keydiag.js";

/** An explicit-kind resolved remote. */
type ExplicitRemote = Extract<ResolvedRemote, { kind: "explicit" }>;

/** Dependencies and knobs for the agent lifecycle functions. */
export interface AgentDeps {
    /** Runtime directory holding the agent socket (created 0700 by the permission preflight). */
    runtimeDir: string;
    /** Logger for lifecycle events. */
    log: Logger;
    /**
     * COMPLETE base environment for the spawned tools (default `minimalEnv()`).
     * Must never carry the caller's own SSH_AUTH_SOCK - the backupkit socket
     * is layered on explicitly where needed.
     */
    env?: Record<string, string>;
    /** Whether an interactive TTY is available. Default: `process.stdin.isTTY === true`. */
    hasTty?: boolean;
    /** Timeout per non-interactive tool call in milliseconds. Default 10000. */
    timeoutMs?: number;
    /** Ends key loading, also while a person is being asked for a passphrase: a stop, or Ctrl-C. */
    signal?: AbortSignal;
    /**
     * True for keys that were loaded before, when a scheduler looks whether the
     * agent still has them. Nobody is asked for a passphrase then, also not at a
     * terminal: the prompt would wait in the middle of the night, and every
     * other target with it. Default false.
     */
    again?: boolean;
    /**
     * True when this process is the SERVICE (`backupkit daemon` under systemd
     * or launchd). Passphrase-protected keys are then refused up front - see
     * {@link findEncryptedKeys} for why a service cannot own one. Default false
     * (a local, user-run process: `backupkit start`, `run`, `check`).
     */
    serviceMode?: boolean;
}

/** The backupkit agent socket path under a runtime directory. */
export function agentSocketPath(runtimeDir: string): string {
    return join(runtimeDir, "agent.sock");
}

/** The resolved base environment for tool spawns. */
function baseEnv(deps: AgentDeps): Record<string, string> {
    return deps.env ?? minimalEnv();
}

/** Whether a person can be asked for a passphrase now. */
function hasTty(deps: AgentDeps): boolean {
    return deps.again !== true && (deps.hasTty ?? process.stdin.isTTY === true);
}

/** Sanitized stderr tail for an actionable tool-failure message. */
function toolTail(stderr: string): string {
    return sanitize(stderr).slice(-512);
}

/** How long to wait for our own stop after a tool ended by SIGINT. */
const STOP_HEARD_MS = 2000;

/**
 * Ctrl-C reaches every program on the terminal, and ssh-add can end of it
 * before this process has heard of it: that stop was recorded as a failed
 * backup. So wait for the stop. When it does not come, only the tool was meant,
 * and its key is not loaded.
 */
async function hearStop(result: ExecResult, signal: AbortSignal | undefined): Promise<void> {
    if (result.signal === "SIGINT" && signal !== undefined) {
        await setTimeout(STOP_HEARD_MS, undefined, { signal }).catch(() => undefined);
    }
}

/**
 * Run one agent tool (ssh-add / ssh-agent / ssh-keygen) with a hard timeout.
 * Throws an actionable SshError when the binary cannot be spawned or the call
 * times out (hang prevention); every other outcome - including non-zero
 * exits - resolves for the caller to judge. `asks` is for a call that asks a
 * person for a passphrase: no timeout then, only the abort `signal` of `deps`.
 */
async function runTool(
    bin: string,
    args: readonly string[],
    env: Record<string, string>,
    deps: AgentDeps,
    asks = false,
): Promise<ExecResult> {
    const timeoutMs = deps.timeoutMs ?? 10_000;
    let result: ExecResult;
    try {
        result = await exec(bin, args, { env, signal: deps.signal, ...(asks ? {} : { timeoutMs }) });
    } catch (error) {
        const message = describeError(error);
        throw new SshError(`${bin} could not be spawned: ${message}`);
    }
    if (result.timedOut) {
        throw new SshError(`${bin} did not answer within ${timeoutMs}ms`);
    }
    await hearStop(result, deps.signal);
    return result;
}

/** Which file is at `path` now, or null. With the time it was made: a disk gives the inode of a deleted file to the next one. */
async function fileAt(path: string): Promise<string | null> {
    const info = await lstat(path, { bigint: true }).catch(() => null);
    return info === null ? null : `${info.ino}:${info.ctimeNs}`;
}

/**
 * Ensure the persistent backupkit agent is alive at `<runtimeDir>/agent.sock`
 * and return the socket path. Probes with `ssh-add -l` (exit 0/1 = alive,
 * adopt it); otherwise spawns `ssh-agent -a <sock>` (its env output is ignored
 * - the socket path is already known). When that fails, the socket is either
 * stale, or another backupkit started its agent there a moment ago: two that
 * started together failed each other, so only a socket that a second probe
 * gets no answer from is removed, and only while it is still that one. Keys are
 * added without lifetime; the agent survives process restarts and `stop()`
 * never kills it.
 */
export async function ensureAgent(deps: AgentDeps): Promise<string> {
    const sock = agentSocketPath(deps.runtimeDir);
    const env = baseEnv(deps);
    /** Whether an agent answers at the socket, which is then adopted. */
    const adopt = async (): Promise<boolean> => {
        const { exitCode } = await runTool("ssh-add", ["-l"], { ...env, SSH_AUTH_SOCK: sock }, deps);
        if (exitCode === null) {
            // A stop ended the question. Taken for "no answer", it removed the
            // socket of an agent that was alive, and nobody could reach the
            // keys in it any more.
            throw new SshError("ssh-add was stopped before it could ask the agent");
        }
        if (exitCode !== 0 && exitCode !== 1) {
            return false;
        }
        deps.log.debug("adopted existing backupkit ssh-agent", { socket: sock });
        return true;
    };
    if (await adopt()) {
        return sock;
    }
    // It was judged when this process started, and a logout can have removed it since.
    await mkdir(deps.runtimeDir, { recursive: true, mode: 0o700 }).catch((error: unknown) => {
        throw new SshError(
            `the folder of backupkit's ssh-agent, ${deps.runtimeDir}, is gone and cannot be made again: ${describeError(error)}. ` +
                "On Linux your last logout removes it. Fix: run `loginctl enable-linger` once, then `backupkit check`",
        );
    });
    let spawned = await runTool("ssh-agent", ["-a", sock], env, deps);
    if (spawned.exitCode !== 0) {
        const silent = await fileAt(sock);
        if (await adopt()) {
            return sock;
        }
        if ((await fileAt(sock)) === silent) {
            await rm(sock, { force: true });
        }
        spawned = await runTool("ssh-agent", ["-a", sock], env, deps);
        // Both had removed the stale one, and the other was first.
        if (spawned.exitCode !== 0 && (await adopt())) {
            return sock;
        }
    }
    if (spawned.exitCode !== 0) {
        throw new SshError(`ssh-agent -a ${sock} failed (exit ${spawned.exitCode}): ${toolTail(spawned.stderr)}`);
    }
    deps.log.debug(`started an ssh-agent at ${sanitize(sock)}`, { socket: sock });
    return sock;
}

/** Whether a path exists (any file kind). */
async function fileExists(path: string): Promise<boolean> {
    try {
        await stat(path);
        return true;
    } catch {
        return false;
    }
}

/**
 * Write a `.pub` sidecar at mode 0644 with O_EXCL (`flag: "wx"`). O_EXCL is
 * load-bearing: `fileExists` probes with `stat`, which FOLLOWS symlinks, so a
 * DANGLING symlink planted at `<key>.pub` reads as absent - and a plain write
 * would then follow it and create/truncate whatever it names, as whatever uid
 * backupkit runs under (root, for the daemon). With O_EXCL the kernel refuses
 * both the dangling symlink and a racing writer. Either outcome means we did
 * NOT generate this sidecar, so it fails loudly rather than treating a file of
 * unknown provenance as ours. Any other failure - a folder that is read-only,
 * as secrets often are - only matters when the file is `needed`.
 */
async function writePubSidecar(pubPath: string, content: string, needed: boolean): Promise<void> {
    try {
        await writeFile(pubPath, content, { mode: 0o644, flag: "wx" });
    } catch (error) {
        const code = typeof error === "object" && error !== null ? (error as { code?: unknown }).code : undefined;
        if (code === "EEXIST") {
            throw new SshError(
                `${pubPath} appeared while backupkit was generating it (a pre-planted symlink or a racing ` +
                    `process won); inspect and remove it, then retry`,
            );
        }
        if (needed) {
            throw new SshError(`${pubPath} could not be written: ${describeError(error)}`);
        }
    }
}

/** Explicit remotes grouped by identityFile in first-seen order (one priming attempt per key; a failure marks every remote in the group). */
function explicitRemotesByKey(remotes: readonly ResolvedRemote[]): Map<string, ExplicitRemote[]> {
    const groups = new Map<string, ExplicitRemote[]>();
    for (const remote of remotes) {
        if (remote.kind === "explicit") {
            const group = groups.get(remote.identityFile);
            if (group === undefined) {
                groups.set(remote.identityFile, [remote]);
            } else {
                group.push(remote);
            }
        }
    }
    return groups;
}

/**
 * The set of key fingerprints currently loaded in the agent, from
 * `ssh-add -l` (exit 1 = agent alive but empty). Each line's second
 * whitespace field is the fingerprint; output is sanitized before parsing.
 */
async function loadedFingerprints(sock: string, deps: AgentDeps): Promise<Set<string>> {
    const result = await runTool("ssh-add", ["-l"], { ...baseEnv(deps), SSH_AUTH_SOCK: sock }, deps);
    if (result.exitCode === 1) {
        return new Set();
    }
    if (result.exitCode !== 0) {
        throw new SshError(`ssh-add -l failed (exit ${result.exitCode}): ${toolTail(result.stderr)}`);
    }
    const fingerprints = new Set<string>();
    for (const raw of result.stdout.split("\n")) {
        const fields = sanitize(raw).trim().split(/\s+/);
        if (fields.length >= 2 && fields[1] !== "") {
            fingerprints.add(fields[1]);
        }
    }
    return fingerprints;
}

/**
 * Probe whether a private key is unencrypted: `ssh-keygen -y -P "" -f <key>`
 * exits 0 and prints the public half. The empty `-P ""` is not a passphrase -
 * invariant 3 holds.
 */
async function probeUnencrypted(key: string, deps: AgentDeps): Promise<ExecResult> {
    return runTool("ssh-keygen", ["-y", "-P", "", "-f", key], baseEnv(deps), deps);
}

/** The key's fingerprint via `ssh-keygen -lf <key>.pub` (second whitespace field, sanitized). */
async function keyFingerprint(pubPath: string, deps: AgentDeps): Promise<string | null> {
    const result = await runTool("ssh-keygen", ["-lf", pubPath], baseEnv(deps), deps);
    if (result.exitCode !== 0) {
        throw new SshError(`ssh-keygen -lf ${pubPath} failed (exit ${result.exitCode}): ${toolTail(result.stderr)}`);
    }
    const fields = sanitize(result.stdout).trim().split(/\s+/);
    return fields.length >= 2 && fields[1] !== "" ? fields[1] : null;
}

/** Run `ssh-add <key>` non-interactively with the given full environment; throws on failure. */
async function sshAdd(key: string, env: Record<string, string>, deps: AgentDeps): Promise<void> {
    const result = await runTool("ssh-add", [key], env, deps);
    if (result.exitCode !== 0) {
        throw new SshError(`ssh-add ${key} failed (exit ${result.exitCode}): ${toolTail(result.stderr) || "it gave no reason - is the passphrase empty?"}`);
    }
    deps.log.info(`loaded key ${sanitize(key)} into the agent`, { key });
}

/** Run `ssh-add <key>` on ssh-add's own TTY prompt: inherited stdio and no timeout, a person is typing. */
async function sshAddAsking(key: string, env: Record<string, string>, deps: AgentDeps): Promise<void> {
    const result = await exec("ssh-add", [key], { env, stdio: "inherit", signal: deps.signal });
    await hearStop(result, deps.signal);
    if (result.exitCode !== 0) {
        // Its own words went to the terminal; of an empty passphrase it says nothing at all.
        throw new SshError(`ssh-add ${key} failed (exit ${result.exitCode ?? "signal"})${result.exitCode === null ? "" : " - ssh-add says why above; if it does not, the passphrase was empty"}`);
    }
    deps.log.info(`loaded key ${sanitize(key)} into the agent`, { key });
}

/**
 * The public half of an encrypted key that has just been loaded. The agent
 * knows it, so nobody types the passphrase a second time for it; only for the
 * older formats, whose fingerprint cannot be read without the passphrase, does
 * ssh-keygen ask again.
 */
async function publicHalf(key: string, env: Record<string, string>, deps: AgentDeps): Promise<string> {
    const own = await runTool("ssh-keygen", ["-lf", key], baseEnv(deps), deps);
    const listed = await runTool("ssh-add", ["-L"], env, deps);
    const line = listed.stdout.split("\n").find((entry) => {
        const digest = createHash("sha256").update(Buffer.from(entry.split(" ")[1] ?? "", "base64")).digest("base64");
        return own.exitCode === 0 && own.stdout.split(" ")[1] === `SHA256:${digest.replace(/=+$/, "")}`;
    });
    if (line !== undefined) {
        return `${line}\n`;
    }
    const generated = await runTool("ssh-keygen", ["-y", "-f", key], env, deps, env.SSH_ASKPASS === undefined);
    if (generated.exitCode !== 0) {
        throw new SshError(`ssh-keygen -y -f ${key} failed (exit ${generated.exitCode ?? "signal"}): ${toolTail(generated.stderr)}`);
    }
    return generated.stdout;
}

/**
 * Prime one explicit remote's key into the agent (spec section 4 steps 2-6):
 * skip when its fingerprint is already loaded, otherwise add it. Whether it
 * needs a passphrase is asked of the key, not of the config: unencrypted keys
 * are added directly, `file:` passphrase keys via the askpass env (the
 * passphrase is never in argv or env - only the file path is), all others via
 * ssh-add's own TTY prompt (backupkit never sees the passphrase), refused with
 * an actionable error when no TTY is present.
 *
 * An encrypted key whose remote declares NO passphrase takes that same TTY
 * prompt when a human is present - `backupkit start` is meant to load every key
 * it was given, and refusing over a missing declaration when the terminal is
 * right there would be a hoop, not a safeguard. Without a TTY it stays the
 * actionable failure it was.
 *
 * A missing `.pub` sidecar is written on the way, 0644 through
 * `writePubSidecar` (O_EXCL - never following a planted symlink): for an
 * unencrypted key any time, for an encrypted one only with a person there.
 */
async function primeKey(
    remote: ExplicitRemote,
    sock: string,
    loaded: Set<string>,
    deps: AgentDeps,
): Promise<void> {
    const key = remote.identityFile;
    const pubPath = `${key}.pub`;
    /** Whether the agent already holds the key that the sidecar names, or the key itself when there is something else in it. */
    const isLoaded = async (): Promise<boolean> => {
        const fingerprint = await keyFingerprint(pubPath, deps).catch((error: unknown) =>
            keyFingerprint(key, deps).catch(() => {
                throw error;
            }),
        );
        if (fingerprint === null || !loaded.has(fingerprint)) {
            return false;
        }
        deps.log.debug("key already loaded in agent", { key });
        return true;
    };
    const hasPub = await fileExists(pubPath);
    if (hasPub && (await isLoaded())) {
        return;
    }

    const agentEnv = { ...baseEnv(deps), SSH_AUTH_SOCK: sock };
    const probe = await probeUnencrypted(key, deps);
    if (probe.exitCode === 0) {
        if (!hasPub) {
            await writePubSidecar(pubPath, probe.stdout, false);
            if (await isLoaded()) {
                return;
            }
        }
        await sshAdd(key, agentEnv, deps);
        return;
    }
    if (!needsPassphrase(probe.stderr)) {
        throw new SshError(`key ${key} cannot be read: ${toolTail(probe.stderr)}`);
    }
    if (!hasTty(deps)) {
        if (deps.again === true && remote.passphrase?.kind !== "file") {
            throw new SshError(`the ssh-agent no longer has the key ${key}. Fix: run \`backupkit check\` in a terminal`);
        }
        if (remote.passphrase === null) {
            throw new SshError(
                `key ${key} is encrypted but remote "${remote.name}" configures no passphrase; ` +
                    `add "passphrase": "file:/path" or "prompt" to the remote, or run "backupkit start" in a terminal`,
            );
        }
        if (!hasPub) {
            throw new SshError(
                `key ${key} is encrypted and has no ${pubPath} sidecar; ` +
                    `run "backupkit check" in a terminal to generate it`,
            );
        }
        if (remote.passphrase.kind === "prompt") {
            throw new SshError(
                `key ${key} is encrypted and not loaded; run "backupkit check" in a terminal`,
            );
        }
    }
    const env = remote.passphrase?.kind === "file" ? { ...agentEnv, ...askpassEnv(remote.passphrase.value) } : agentEnv;
    await (remote.passphrase?.kind === "file" ? sshAdd : sshAddAsking)(key, env, deps);
    if (!hasPub) {
        await writePubSidecar(pubPath, await publicHalf(key, env, deps), true);
    }
}

/** One explicit remote whose private key is passphrase-protected. */
export interface EncryptedKey {
    /** The remote's short name (its key in config `remotes`). */
    remote: string;
    /** Absolute path of the encrypted private key. */
    key: string;
}

/**
 * Every unique explicit-remote key that is passphrase-protected, in config
 * order. Only ssh-keygen naming a passphrase makes it one, whatever the remote
 * declares: a key that cannot be read for another reason used to be called
 * encrypted, and one damaged file kept the service from starting at all.
 *
 * Why the service refuses these outright (see {@link loadKeys}): unlocking a
 * key needs either a human at a TTY - which a launchd/systemd unit never has -
 * or the passphrase in a file next to the key, which buys no secrecy over an
 * unencrypted key while adding a second secret to lose. A service therefore
 * takes ONLY unencrypted keys; an operator who wants a passphrase runs
 * `backupkit start` in their own session, where an agent can be unlocked once
 * and interactively.
 */
export async function findEncryptedKeys(
    remotes: readonly ResolvedRemote[],
    deps: AgentDeps,
): Promise<EncryptedKey[]> {
    const encrypted: EncryptedKey[] = [];
    for (const group of explicitRemotesByKey(remotes).values()) {
        const remote = group[0];
        const probe = await probeUnencrypted(remote.identityFile, deps);
        if (probe.exitCode !== 0 && needsPassphrase(probe.stderr)) {
            encrypted.push({ remote: remote.name, key: remote.identityFile });
        }
    }
    return encrypted;
}

/** The operator-facing message for keys a service cannot unlock (one wording, two call sites). */
export function encryptedKeysMessage(keys: readonly EncryptedKey[]): string {
    const list = keys.map((entry) => `${entry.key} (remote "${entry.remote}")`).join(", ");
    return (
        `passphrase-protected keys are not supported when backupkit runs as a service: ${list}. ` +
        "A service has no terminal to unlock a key on. Either give the service its own key with no " +
        'passphrase (ssh-keygen -t ed25519 -N ""), or stop the service and run "backupkit start" in ' +
        "your own session instead - it starts an ssh-agent, prompts once for each key, and then " +
        "schedules exactly like the service does."
    );
}

/** The outcome of `loadKeys`: the agent socket plus every per-remote priming failure. */
export interface LoadKeysResult {
    /** The agent socket path for explicit-remote spawns, or null without an agent: none is needed (no explicit remote), or none can be used. */
    sock: string | null;
    /** Remote name -> actionable priming-failure message; every remote sharing an un-primeable identityFile is listed. Empty when all keys primed. */
    failures: Map<string, string>;
}

/**
 * Prime every unique explicit-remote key into the persistent agent, ensuring
 * the agent first. Alias remotes are skipped entirely, and a remote list with
 * no explicit remote starts no agent at all and spawns nothing (`sock` is
 * null). Key priming is per-remote fault-isolated (spec section 4 step 5): a
 * key that cannot be primed - e.g. an encrypted `prompt` key with no TTY -
 * lands in `failures` for every remote using it, so the caller fails only
 * that remote's targets while the daemon and every other remote keep running.
 *
 * An agent that cannot start or answer is the problem of the remotes that need
 * it, too: it used to end the whole pass, also for targets that use no agent,
 * and `status` had no failure to show. A key without a passphrase does not need
 * it - ssh reads that one from its file (`-i`) - and `sock` is null then, or ssh
 * would wait for the agent as well.
 *
 * `serviceMode` is the one exception to that fault isolation: a
 * passphrase-protected key THROWS instead, before any agent is started, so the
 * service refuses to come up rather than running half-blind forever (its
 * targets would fail every tick with an error no unattended process can ever
 * resolve). See {@link findEncryptedKeys}.
 */
export async function loadKeys(remotes: readonly ResolvedRemote[], deps: AgentDeps): Promise<LoadKeysResult> {
    const groups = explicitRemotesByKey(remotes);
    if (groups.size === 0) {
        deps.log.debug("no explicit remotes - agent not started");
        return { sock: null, failures: new Map() };
    }
    if (deps.serviceMode === true) {
        const encrypted = await findEncryptedKeys(remotes, deps);
        if (encrypted.length > 0) {
            throw new SshError(encryptedKeysMessage(encrypted));
        }
    }
    let sock: string | null = null;
    let loaded = new Set<string>();
    let noAgent: unknown = null;
    try {
        const alive = await ensureAgent(deps);
        loaded = await loadedFingerprints(alive, deps);
        sock = alive;
    } catch (error) {
        deps.log.debug("no ssh-agent", { error: describeError(error) });
        noAgent = error;
    }
    const failures = new Map<string, string>();
    /** Whether the caller has been told to stop. */
    const stopped = (): boolean => deps.signal?.aborted === true;
    for (const group of groups.values()) {
        if (stopped()) {
            break;
        }
        try {
            if (sock !== null) {
                await primeKey(group[0], sock, loaded, deps);
            } else if ((await probeUnencrypted(group[0].identityFile, deps)).exitCode !== 0) {
                throw noAgent;
            }
        } catch (error) {
            if (stopped()) {
                break;
            }
            const message = describeError(error);
            for (const remote of group) {
                failures.set(remote.name, message);
            }
            deps.log.error(
                `the SSH key ${sanitize(group[0].identityFile)} could not be loaded into the agent - every target using it will fail until that is fixed`,
                { key: group[0].identityFile, error: message },
            );
        }
    }
    return { sock, failures };
}
