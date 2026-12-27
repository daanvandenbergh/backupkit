/**
 * Which folder a path really is. Two paths can be written differently and be
 * one folder - a symlink, a bind mount, or upper and lower case on a disk that
 * does not tell them apart - and the config check compares only how they are
 * written. A mirror into another target's archive under a second name deleted
 * every snapshot in it and called that a success. On this machine `checkPlace`
 * asks the disk, for a push `checkServerPlace` asks the server.
 */

import { access, constants, realpath, stat, statfs } from "node:fs/promises";
import { dirname } from "node:path";

import type { ResolvedConfig, ResolvedTarget } from "../../config/types.js";
import { exec, type ExecResult } from "../../exec/exec.js";
import { ConfigError, describeError, SshError } from "../../shared/errors.js";
import type { Logger } from "../../shared/logger.js";
import type { ResolvedRemote } from "../../shared/types.js";

/** A file or folder as the disk knows it: its own id (device and inode), then those of all the folders it lies in. */
export type Place = readonly string[];

/**
 * The place of a path, or null when there is nothing there, or nothing this
 * process may see. The ids are read as bigint: large inode numbers of two
 * folders can round to the same double.
 *
 * ponytail: a bind mount of a folder INSIDE another destination is not
 * recognised as inside it, because above it are the parents of the mount
 * point, not those of the folder. The mount table would tell.
 */
export async function placeOf(path: string): Promise<Place | null> {
    try {
        const ids: string[] = [];
        for (let at = await realpath(path); ; at = dirname(at)) {
            const { dev, ino } = await stat(at, { bigint: true });
            ids.push(`${dev}:${ino}`);
            if (dirname(at) === at) {
                return ids;
            }
        }
    } catch {
        return null;
    }
}

/** The types that `statfs` of Linux gives: ext2 to ext4, XFS, Btrfs and ZFS. */
const LASTING_DISKS: readonly number[] = [0xef53, 0x58465342, 0x9123683e, 0x2fc12fc1];

/** How many files `statfs` of a Mac says that a Mac OS Extended (HFS+) disk can hold, whatever its size: the limit of that format. */
const HFS_FILES = 0xffffffff - 16;

/**
 * Whether a folder on the disk at `path` keeps its number and its birth time for as
 * long as it exists. On any other disk, such as exFAT or a network share, a folder
 * with an unknown number can be a known one.
 *
 * A Mac numbers its types in the order in which it loads them, so there the one of
 * APFS is that of the disk it runs from.
 */
export async function keepsNumbers(path: string): Promise<boolean> {
    const { type, files } = await statfs(path);
    if (process.platform === "darwin") {
        return files === HFS_FILES || type === (await statfs("/")).type;
    }
    return process.platform === "linux" && LASTING_DISKS.includes(type);
}

/** How long a disk that is not the target's own may take to answer: one that is asleep, or a busy machine, needs a few seconds. */
export const ANSWER_MS = 10_000;

/** The same for the target's own disk. Without it there is no backup, so it gets the time that a slow one can need. */
export const OWN_DISK_MS = 60_000;

/** The questions to a disk that have no answer yet, by path, and when each was asked. */
const asked = new Map<string, { answer: Promise<boolean>; at: number }>();

/**
 * Whether the disk at `path` answers. A share whose server is gone does not, and
 * a look at it by this process holds one of Node's few file threads for as long
 * as that lasts: after the backup the process could not even end. So another
 * program goes first, one at a time per path. When that one cannot be killed
 * either it is given up on `patienceMs` after it was started, and from then on the
 * answer is no at once, until it ends. One that a signal ended has not answered:
 * Ctrl-C reaches it too. A stop (`signal`) is not kept waiting, and nothing keeps
 * this process running once nobody waits: `run` had printed its last line, and
 * stayed until the server of the share was back.
 */
export async function answers(path: string, patienceMs = ANSWER_MS, signal?: AbortSignal): Promise<boolean> {
    if (signal?.aborted === true) {
        return false;
    }
    const look = asked.get(path) ?? {
        at: performance.now(),
        answer: exec("ls", ["-d", `${path}/.`], { timeoutMs: patienceMs, background: true, signal })
            .then(
                async ({ exitCode, timedOut }) => {
                    if (exitCode === null && !timedOut) {
                        // Ctrl-C, and this process can hear of the end of the other one before it gets the signal itself: the
                        // caller saw no stop, and the target had FAILED because its disk did not answer.
                        await new Promise((resolve) => setTimeout(resolve, 100));
                    }
                    return exitCode !== null;
                },
                () => true,
            )
            .finally(() => asked.delete(path)),
    };
    asked.set(path, look);
    const left = look.at + patienceMs + 3000 - performance.now();
    if (left <= 0) {
        return false;
    }
    return new Promise((resolve) => {
        /** Settle, and leave nothing behind that waits. */
        const done = (answer: boolean): void => {
            clearTimeout(timer);
            signal?.removeEventListener("abort", giveUp);
            resolve(answer);
        };
        const giveUp = (): void => done(false);
        const timer = setTimeout(giveUp, left);
        signal?.addEventListener("abort", giveUp, { once: true });
        void look.answer.then(done);
    });
}

/**
 * What tells the file at `path` from a later version of it: "" once it is not there any more, or cannot be read. Not
 * its time alone: a copy can have the time of the original.
 */
export async function versionOf(path: string): Promise<string> {
    return stat(path).then(({ mtimeMs, size, ino }) => `${mtimeMs} ${size} ${ino}`, () => "");
}

/** `versionOf`, or null when the disk of the file does not answer. */
export async function versionNow(path: string, signal?: AbortSignal): Promise<string | null> {
    return (await answers(path, undefined, signal)) ? versionOf(path) : null;
}

/** Why the folder at `path` cannot be the source of a push, or null. rsync says the same, but only once a backup is due. */
export async function sourceProblem(path: string): Promise<string | null> {
    if (!(await answers(path, OWN_DISK_MS))) {
        return noAnswer(path);
    }
    try {
        if (!(await stat(path)).isDirectory()) {
            return `the source ${path} is a file - name the folder that it is in`;
        }
        await access(path, constants.R_OK | constants.X_OK);
        return null;
    } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        return code === "ENOENT" || code === "ENOTDIR" ? `the source ${path} does not exist` : `the source ${path} cannot be read by this user (${code})`;
    }
}

/** What is said about a disk that gave no answer. */
export function noAnswer(path: string): string {
    return `the disk of ${path} does not answer - a network share whose server is gone?`;
}

/**
 * `placeOf` for a folder that is not the target's own. On a disk that does not
 * answer it counts as not there, or the dead share of a target that was disabled
 * for that very reason stopped every other target. That is safe: were it our own
 * folder, which has just answered, it would answer too.
 */
async function placeOfOther(path: string): Promise<Place | null> {
    return (await answers(path)) ? placeOf(path) : null;
}

/** Whether `inner` is `outer`, or lies anywhere in it. False when either is not there. */
export function holds(outer: Place | null, inner: Place | null): boolean {
    return outer !== null && inner !== null && inner.includes(outer[0]);
}

/** Refuse `target`, whose destination is at `own`, when that is the folder of `other`, or one of them lies in the other. */
function assertApart(target: ResolvedTarget, own: Place | null, other: ResolvedTarget, place: Place | null): void {
    if (!holds(own, place) && !holds(place, own)) {
        return;
    }
    const same = own?.[0] === place?.[0] ? "are the same folder" : "lie one inside the other";
    throw new ConfigError(
        `the destinations of target ${target.name} (${target.dst.path}) and target ${other.name} (${other.dst.path}) ${same} ` +
            "on the disk, so one could delete the backups of the other. Fix: give each target a folder of its own",
    );
}

/** Every file and folder of backupkit's own that this config names, with the word a person knows it by, or can move it by. */
function ownFiles(config: ResolvedConfig, runtimeDir: string): [what: string, path: string][] {
    const files: [string, string][] = [
        ["the config file", config.configPath],
        ...config.includedFiles.map((path): [string, string] => ["the included config file", path]),
        ['the state directory ("stateDir")', config.stateDir],
        ["the runtime directory ($XDG_RUNTIME_DIR)", runtimeDir],
    ];
    if (config.logging.file !== null) {
        files.push(["the log file", config.logging.file]);
    }
    for (const remote of Object.values(config.remotes)) {
        if (remote.kind === "explicit") {
            files.push(["the key", remote.identityFile], ["the known_hosts file", remote.knownHostsFile]);
            if (remote.passphrase?.kind === "file") {
                files.push(["the passphrase file", remote.passphrase.value]);
            }
        }
    }
    return files;
}

/**
 * Refuse a target whose local destination is, on the disk, the same folder as
 * the destination of another target, or one inside the other - disabled targets
 * too, their archives are there all the same. A mirror also when backupkit's own
 * config, state, log or keys lie in its destination: it deletes what the source
 * does not have. An entry in `exclude` is no way out, because rsync runs with
 * `--delete-excluded`.
 *
 * Whoever opens the destination asks this right before (rule 81), not the
 * config check and not the preflight: what is not there now, such as a disk
 * that is not plugged in, collides with nothing and must stop nobody else.
 */
export async function checkPlace(target: ResolvedTarget, config: ResolvedConfig, runtimeDir: string): Promise<void> {
    const own = await placeOf(target.dst.path);
    const others = config.targets.filter((other) => other.name !== target.name && other.dst.kind === "local");
    const places = await Promise.all(others.map((other) => placeOfOther(other.dst.path)));
    others.forEach((other, i) => assertApart(target, own, other, places[i]));
    if (target.mode !== "mirror") {
        return;
    }
    const files = ownFiles(config, runtimeDir);
    // The folder it is in as well: the path can be a symlink that leads out of
    // the destination, or a log file that is not written yet.
    const inside = await Promise.all(files.map(async ([, path]) => holds(own, await placeOfOther(path)) || holds(own, await placeOfOther(dirname(path)))));
    const found = files[inside.indexOf(true)];
    if (found !== undefined) {
        throw new ConfigError(
            `${found[0]} of backupkit, ${found[1]}, lies in the destination of this mirror, which would delete or replace it, also with ` +
                'an "exclude". Fix: move it somewhere else, or give the mirror another destination',
        );
    }
}

/** The account a remote connects to: `user@host:port` for an explicit one, the alias for an alias. */
export function remoteIdentity(remote: ResolvedRemote): string {
    return remote.kind === "alias" ? remote.alias : `${remote.user}@${remote.host.toLowerCase()}:${remote.port}`;
}

/**
 * Prints one line per folder: "=", then the ids of the folder and of all it lies
 * in, as `placeOf` has them. The kernel follows `..` to where a folder really
 * is, so a symlink in the path changes nothing. The root is its own parent, and
 * that ends the loop. `-c` is GNU and busybox, `-f` BSD and macOS.
 */
const PLACES_SCRIPT =
    'for root; do at=$root/. was= ids=; while now=$(stat -c %d:%i "$at" 2>/dev/null || stat -f %d:%i "$at" 2>/dev/null) && ' +
    '[ "$now" != "$was" ]; do ids="$ids $now" was=$now at=$at/..; done; echo "=$ids"; done';

/**
 * `checkPlace` for a push: refuse a target whose destination is, on the server,
 * the folder of another target that pushes to the same account, or one inside
 * the other. `run` executes a command there.
 *
 * Only for a target without the jail (the caller's to see to): the jail allows
 * no such command, and fixes the folder itself. A server that cannot answer - no
 * `stat`, a shell that takes few commands, a folder that is not there yet - is
 * no reason to refuse a backup. One that cannot be reached is: what comes next
 * needs it as well, and after a drop of a moment that would go on unchecked.
 */
export async function checkServerPlace(
    target: ResolvedTarget,
    config: ResolvedConfig,
    run: (argv: readonly string[]) => Promise<ExecResult>,
    log: Logger,
): Promise<void> {
    const { dst } = target;
    // The same account only: another one on that server can see another "/".
    const others = config.targets.filter(
        (other) =>
            other.name !== target.name &&
            dst.kind === "remote" &&
            other.dst.kind === "remote" &&
            remoteIdentity(other.dst.remote) === remoteIdentity(dst.remote),
    );
    if (others.length === 0) {
        return;
    }
    let places: string[][];
    try {
        const { stdout } = await run(["sh", "-c", PLACES_SCRIPT, "sh", dst.path, ...others.map((other) => other.dst.path)]);
        // A login shell may say something of its own first.
        places = stdout.split("\n").filter((line) => line.startsWith("=")).map((line) => line.slice(1).split(" ").filter((id) => id !== ""));
    } catch (error) {
        if (error instanceof SshError && error.noConnection) {
            throw error;
        }
        log.debug("could not compare the destinations on the server", { target: target.name, error: describeError(error) });
        return;
    }
    if (places.length !== others.length + 1 || places[0].length === 0) {
        log.debug("the server does not say which folders the destinations are", { target: target.name });
        return;
    }
    const [own, ...rest] = places;
    others.forEach((other, i) => assertApart(target, own, other, rest[i].length === 0 ? null : rest[i]));
}
