/**
 * Which folder a path really is. Two paths can be written differently and be
 * one folder - a symlink, a bind mount, or upper and lower case on a disk that
 * does not tell them apart - and the config check compares only how they are
 * written. A mirror into another target's archive under a second name deleted
 * every snapshot in it and called that a success.
 */

import { realpath, stat } from "node:fs/promises";
import { dirname } from "node:path";

import type { ResolvedConfig, ResolvedTarget } from "../../config/types.js";
import { ConfigError } from "../../shared/errors.js";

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

/** Whether `inner` is `outer`, or lies anywhere in it. False when either is not there. */
export function holds(outer: Place | null, inner: Place | null): boolean {
    return outer !== null && inner !== null && inner.includes(outer[0]);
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
    for (const other of config.targets) {
        if (other.name === target.name || other.dst.kind !== "local") {
            continue;
        }
        const place = await placeOf(other.dst.path);
        if (holds(own, place) || holds(place, own)) {
            const same = own?.[0] === place?.[0] ? "are the same folder" : "lie one inside the other";
            throw new ConfigError(
                `the destinations of target ${target.name} (${target.dst.path}) and target ${other.name} (${other.dst.path}) ${same} ` +
                    "on the disk, so one could delete the backups of the other. Fix: give each target a folder of its own",
            );
        }
    }
    if (target.mode !== "mirror") {
        return;
    }
    for (const [what, path] of ownFiles(config, runtimeDir)) {
        // The folder it is in as well: the path can be a symlink that leads out
        // of the destination, or a log file that is not written yet.
        if (holds(own, await placeOf(path)) || holds(own, await placeOf(dirname(path)))) {
            throw new ConfigError(
                `${what} of backupkit, ${path}, lies in the destination of this mirror, which would delete or replace it, also with ` +
                    'an "exclude". Fix: move it somewhere else, or give the mirror another destination',
            );
        }
    }
}
