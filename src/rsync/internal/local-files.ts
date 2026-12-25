/**
 * What this module does on the local disk itself, next to the rsync it spawns:
 * hand rsync the list of paths a run leaves out, and find out whether the disk
 * the copy went to has silently merged names.
 */

import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, chown, link, lstat, mkdir, mkdtemp, readdir, rename, rm, rmdir, stat, statfs, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { exec } from "../../exec/exec.js";
import type { Endpoint } from "../../shared/types.js";
import { DISK_FOLDERS, REWRITTEN } from "./args.js";
import { relativePath } from "./classify.js";

/**
 * An rsync pattern matching exactly one path under the transfer root.
 * rsync reads a backslash as an escape only in a pattern that has a wildcard.
 */
function exactly(path: string): string {
    return `/${/[*?[]/.test(path) ? path.replace(/[\\*?[]/g, "\\$&") : path}`;
}

/**
 * Run `fn` with a private file that leaves out exactly these paths - byte
 * strings relative to the source, as `classify.ts` returns them - for
 * `TransferSpec.excludeFile`, or with undefined when there are none. rsync
 * deletes what the destination has of `paths`, and keeps what it has of
 * `keep`. The file is gone afterwards.
 *
 * A file, not arguments: a source with thousands of unreadable files made the
 * repeated pass fail with E2BIG before rsync even started, on every run.
 */
export async function withExcludeFile<T>(
    paths: Iterable<string>,
    fn: (file?: string) => Promise<T>,
    keep: Iterable<string> = [],
): Promise<T> {
    // With --delete-excluded a plain rule is one for the sending side only;
    // "sr" makes it one for both, which protects the file at the other end.
    const rules = [...[...paths].map((path) => `- ${exactly(path)}`), ...[...keep].map((path) => `-,sr ${exactly(path)}`)];
    return rules.length === 0 ? fn() : withRuleFile(rules, fn);
}

/** Run `fn` with a private file of rsync filter rules, one per byte string, that is gone afterwards. */
async function withRuleFile<T>(rules: string[], fn: (file: string) => Promise<T>): Promise<T> {
    if (rules.some((rule) => rule.includes("\0"))) {
        throw new Error("a file name with a NUL in it cannot be left out");
    }
    const dir = await mkdtemp(join(tmpdir(), "backupkit-"));
    try {
        const file = join(dir, "left-out");
        await writeFile(file, rules.join("\0"), { encoding: "latin1", mode: 0o600 });
        return await fn(file);
    } finally {
        await rm(dir, { recursive: true, force: true });
    }
}

/** What the functions below make in a folder to find out about its disk, also as HFS+ lists it. */
const PROBE_NAME = /^\.backupkit-((\u00e9|e\u0301)-)?[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}(-2)?$/;

/** How old such a thing is when whoever made it is surely gone. It is there for a few milliseconds. */
const PROBE_LEFT_MS = 10 * 60_000;

/**
 * Delete what a backupkit that was killed at that moment left of them in `dir`: the next runs refused to mirror to
 * a folder that had something else in it. Only what is empty, as all of them are.
 */
export async function sweepProbes(dir: string): Promise<void> {
    for (const name of (await readdir(dir).catch((): string[] => [])).filter((entry) => PROBE_NAME.test(entry))) {
        const probe = join(dir, name);
        const found = await lstat(probe).catch(() => null);
        if (found !== null && Date.now() - found.mtimeMs > PROBE_LEFT_MS && (found.isDirectory() || (found.isFile() && found.size === 0))) {
            // macOS 15 does not find a folder of an exFAT disk by the name that it lists it with, when that is to be removed.
            await (found.isDirectory() ? rmdir(probe).catch(() => rmdir(join(dir, name.normalize("NFC")))) : rm(probe)).catch(() => undefined);
        }
    }
}

/**
 * Whether the disk under the folder `dir` lists names decomposed - an accent as
 * a letter of its own, whatever it was given - as HFS+, exFAT and FAT do on a
 * Mac. Found out by making a folder there and removing it again.
 *
 * Where that is not possible (the disk is full, or this user may not write to `dir`, the mirror of a read-only
 * folder), only a disk like that of the system itself, APFS, is known not to. For any other: true. Then a mirror
 * keeps a file too many, and `verify` does not count one. After a wrong "no" the mirror deletes files that the source still has.
 */
export async function listsDecomposed(dir: string): Promise<boolean> {
    if (process.platform !== "darwin") {
        return false;
    }
    const made = `.backupkit-\u00e9-${randomUUID()}`;
    try {
        await mkdir(join(dir, made));
        try {
            return !(await readdir(dir)).includes(made);
        } finally {
            await rmdir(join(dir, made)).catch(() => undefined);
        }
    } catch {
        return !(await isLikeSystemDisk(dir).catch(() => false));
    }
}

/** Whether the disk under `dir` has the same kind of file system as the one of this machine itself. */
async function isLikeSystemDisk(dir: string): Promise<boolean> {
    return (await statfs(dir)).type === (await statfs("/")).type;
}

/**
 * Whether the disk under the folder `dir` takes a new owner or group for a file
 * without an error, and keeps the old one. A Mac does so on every external disk
 * unless it is told not to, and Linux on many a network share. Found out by making
 * a folder there and removing it again; false where that is not possible, or when
 * this user has no other group to try.
 */
export async function ignoresOwners(dir: string): Promise<boolean> {
    const root = process.getuid?.() === 0;
    const made = join(dir, `.backupkit-${randomUUID()}`);
    try {
        await mkdir(made);
        try {
            const { uid, gid } = await lstat(made);
            const other = root ? gid + 1 : process.getgroups?.().find((group) => group !== gid);
            if (other === undefined) {
                return false;
            }
            await chown(made, root ? uid + 1 : uid, other);
            return (await lstat(made)).gid === gid;
        } finally {
            await rmdir(made).catch(() => undefined);
        }
    } catch {
        return false;
    }
}

/** Whether the disk under the folder `dir` has no hard links. Found out by making a file there and removing it again; false where that is not possible. */
export async function lacksHardLinks(dir: string): Promise<boolean> {
    const made = join(dir, `.backupkit-${randomUUID()}`);
    try {
        await writeFile(made, "", { flag: "wx", mode: 0o600 });
    } catch {
        return false;
    }
    try {
        return await link(made, `${made}-2`).then(() => false, () => true);
    } finally {
        await Promise.all([made, `${made}-2`].map((path) => rm(path, { force: true }).catch(() => undefined)));
    }
}

/** A name that a disk can have listed decomposed: with an accent as a letter of its own, or a Korean syllable in parts. */
const DECOMPOSED = /\p{M}|[\u1100-\u11ff]/u;

/** The latest date that a disk makes of the start of 1970: FAT and exFAT begin at 1980, in local time. */
const NO_DATE_MS = Date.UTC(1980, 0, 3);

/** What `deleteRewritten` looks for: files that may be half, or everything. */
export type Sweep = "half" | "all";

/**
 * Delete from the folder `dir`, on a disk that lists names decomposed, what
 * rsync would and cannot: `paths` - byte strings relative to it - and, of what
 * has a name that `KEEP_REWRITTEN` keeps, everything or the files that may be
 * half. rsync gives a file the date it has at the source when it is complete.
 * Half a file has none (the start of 1970) or, from an older rsync and on FAT,
 * that of the last write: after `dir` was made.
 *
 * macOS 15 on exFAT says there is no such file when a listed name is to be
 * deleted, and rsync takes that for done: half a file of an interrupted run was
 * saved as a good one. Renaming works, so these get another name first.
 */
export async function deleteRewritten(dir: string, paths: Iterable<string>, sweep?: Sweep): Promise<void> {
    const doomed: string[] = [];
    /**
     * Give `path` a name that can be deleted, and return that. The old one when
     * macOS does not find it: a `._name` has moved along with its file, and on
     * FAT it is the other way round, where rsync can delete it as it is.
     */
    const renamed = async (path: string): Promise<string> => {
        const plain = join(dirname(path), `.deleting-${randomUUID()}`);
        try {
            await rename(path, plain);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") {
                return path;
            }
            throw error;
        }
        doomed.push(plain);
        return plain;
    };
    /** What is in the folder `path`, or nothing when it is gone. Rejects when this user may not look into it. */
    const inside = (path: string) =>
        readdir(path, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") {
                return [];
            }
            throw error;
        });
    const todo: string[] = [];
    for (const path of await existing(dir, [...paths])) {
        const now = await renamed(join(dir, Buffer.from(path, "latin1").toString("utf8")));
        // Never into a symlink: this emptied the live folder that one pointed to.
        if ((await lstat(now).catch(() => null))?.isDirectory() === true) {
            todo.push(now);
        }
    }
    if (sweep !== undefined) {
        // Room for a clock that counts in steps of two seconds, as that of FAT.
        const born = (await stat(dir).catch(() => null))?.birthtimeMs ?? 0;
        const half = async (path: string): Promise<boolean> => {
            const written = (await lstat(path).catch(() => null))?.mtimeMs ?? 0;
            return written < NO_DATE_MS || written >= born - 2000;
        };
        const folders = [dir];
        for (let next = folders.pop(); next !== undefined; next = folders.pop()) {
            for (const entry of await inside(next)) {
                const path = join(next, entry.name);
                const doom = REWRITTEN.test(entry.name) && (sweep === "all" || (entry.isFile() && (await half(path))));
                const now = doom ? await renamed(path) : path;
                if (entry.isDirectory()) {
                    folders.push(now);
                }
            }
        }
    }
    for (let next = todo.pop(); next !== undefined; next = todo.pop()) {
        for (const entry of await inside(next)) {
            const path = join(next, entry.name);
            const now = DECOMPOSED.test(entry.name) ? await renamed(path) : path;
            if (entry.isDirectory()) {
                todo.push(now);
            }
        }
    }
    for (const path of doomed.reverse()) {
        await rm(path, { recursive: true, force: true });
    }
}

/**
 * Those of `paths` - byte strings relative to `dir` - that exist there. Not one
 * behind a symlink: what that points to is not in the copy, and can be the data
 * that is being backed up. And not one that leads out of it (`relativePath`).
 */
export async function existing(dir: string, paths: string[]): Promise<string[]> {
    const root = Buffer.from(`${dir}/`).toString("latin1");
    const look = (path: string) => lstat(Buffer.from(root + path, "latin1")).catch(() => null);
    const found: string[] = [];
    for (const path of paths.filter((entry) => relativePath(entry) !== null)) {
        let there = (await look(path)) !== null;
        for (let folder = dirname(path); there && folder !== "."; folder = dirname(folder)) {
            there = (await look(folder))?.isDirectory() === true;
        }
        if (there) {
            found.push(path);
        }
    }
    return found;
}

/** The size in bytes of the files `paths` together, byte strings relative to `dir`. One that is gone counts for nothing. */
export async function sizeOf(dir: string, paths: readonly string[]): Promise<number> {
    const root = Buffer.from(`${dir}/`).toString("latin1");
    let bytes = 0;
    for (const path of paths) {
        bytes += (await lstat(Buffer.from(root + path, "latin1")).catch(() => null))?.size ?? 0;
    }
    return bytes;
}

/**
 * Whether the disk under `dir` treats `README` and `readme` as one name, tried
 * on an entry that is already there. True as well when no entry has a letter to
 * try it with: the caller then counts for nothing, which only costs time.
 */
async function ignoresCase(dir: string): Promise<boolean> {
    const name = (await readdir(dir)).find((entry) => /[a-z]/i.test(entry));
    if (name === undefined) {
        return true;
    }
    const flipped = name.replace(/[a-z]/gi, (letter) => (letter < "a" ? letter.toLowerCase() : letter.toUpperCase()));
    const [one, other] = await Promise.all([name, flipped].map((entry) => lstat(join(dir, entry)).catch(() => null)));
    return one !== null && other !== null && one.ino === other.ino && one.dev === other.dev;
}

/** The `._name` file for the attributes of the folder it is in: that of the top folder of a disk, which has no other place for them. */
const OWN_SIDECAR = "._.";

/** Whether `dir` is the top folder of a disk. Anywhere else a `._.` came with the source. */
async function isTop(dir: string): Promise<boolean> {
    const [here, above] = await Promise.all([dir, dirname(dir)].map((path) => stat(path).catch(() => null)));
    return here !== null && above !== null && here.dev !== above.dev;
}

/**
 * Whether macOS keeps the attributes of `dir` in a `._name` file next to it, as
 * it does on exFAT and some network disks. Then every `._name` below it is, or
 * is treated as, such a file as well. For the top folder of a disk it is one
 * inside. Without that, all of them counted as files that a mirror was about to
 * delete, and as many real ones could go before its limit was reached: all 300
 * of a mirror whose source went away.
 */
export async function hasSidecar(dir: string): Promise<boolean> {
    if (process.platform !== "darwin") {
        return false;
    }
    const place = (await isTop(dir)) ? join(dir, OWN_SIDECAR) : join(dirname(dir), `._${basename(dir)}`);
    return (await lstat(place).catch(() => null)) !== null;
}

/**
 * Whether the mirror in `dir` has something at its top that is never deleted for
 * its name (`KEEP_REWRITTEN`). A dry run does not say so: with everything else
 * in the source new, a full mirror looked like an empty one.
 */
export async function hasKept(dir: string): Promise<boolean> {
    return (await readdir(dir).catch(() => [])).some((name) => REWRITTEN.test(name));
}

/** Whether `path`, below a mirror, is one of the folders that rsync leaves alone there because they may be the disk's own. */
export function isDiskFolder(path: string): boolean {
    return DISK_FOLDERS.includes(path);
}

/** Whether the mirror in `dir` has such a folder, of the disk or of the source. */
export async function hasDiskFolder(dir: string): Promise<boolean> {
    return (await readdir(dir).catch(() => [])).some(isDiskFolder);
}

/**
 * Whether macOS may keep attributes in `._name` files on the disk under `dir`:
 * never on the system disk's own format and on HFS+, where a `._name` is a file
 * like any other. The number that stands for HFS+ is another one on each start
 * of the Mac, so `mount` has to say which disks have it.
 */
async function mayHaveSidecars(dir: string): Promise<boolean> {
    if (process.platform !== "darwin" || (await isLikeSystemDisk(dir))) {
        return false;
    }
    const { stdout } = await exec("/sbin/mount", ["-t", "hfs"], { timeoutMs: 10_000 });
    const { dev } = await stat(dir);
    const tops = [...stdout.matchAll(/^\S+ on (.*) \(/gm)].map(([, top]) => stat(top).catch(() => null));
    return !(await Promise.all(tops)).some((top) => top?.dev === dev);
}

/**
 * Those of `extras` - paths that only the copy in `dir` has, as byte strings -
 * that macOS made there itself, for the attributes of the file next to them.
 */
export async function sidecarsAmong(dir: string, extras: string[]): Promise<Set<string>> {
    const owners = new Map(extras.map((path) => [path.replace(/(^|\/)\._([^/]+)$/, "$1$2"), path] as const).filter(([owner, path]) => owner !== path));
    if (owners.size === 0 || !(await mayHaveSidecars(dir))) {
        return new Set();
    }
    const found = (await existing(dir, [...owners.keys()])).map((owner) => owners.get(owner) as string);
    return new Set([...found, ...(extras.includes(OWN_SIDECAR) && (await isTop(dir)) ? [OWN_SIDECAR] : [])]);
}

/** Whether to leave out a path, relative to the folder that is being counted; its folder was not left out. */
export type SkipPath = (path: string) => boolean;

/** Whether there is a file at `path` (a byte string) below the folder `dir` that this user may not read, whatever is in it. */
export async function isUnreadable(dir: string, path: string): Promise<boolean> {
    const file = Buffer.from(join(Buffer.from(dir).toString("latin1"), path), "latin1");
    return access(file, constants.R_OK).then(() => false, (error: NodeJS.ErrnoException) => error.code === "EACCES");
}

/** How many entries there are at and below the `paths` of a copy, byte strings relative to it. Of one on a server only `paths` themselves are known. */
export async function entriesIn(copy: Endpoint, paths: readonly string[]): Promise<number> {
    let total = 0;
    for (const path of paths) {
        const here = copy.kind === "local" ? join(copy.path, Buffer.from(path, "latin1").toString("utf8")) : null;
        total += here === null ? 1 : await countEntries(here, [], () => false).then(({ entries }) => entries, () => 1);
    }
    return total;
}

/**
 * How many files, directories and symlinks there are at and below `dir`, itself
 * included, and how many of those are a `._name` next to a `name`. One of the
 * folders `locked` counts as empty when it cannot be listed, whatever its case in
 * the copy; any other rejects.
 * Leaves out each path below `dir` for which `skip` is true, with everything in it.
 */
async function countEntries(dir: string, locked: readonly string[], skip: SkipPath): Promise<{ entries: number; sidecars: number }> {
    const count = { entries: 1, sidecars: 0 };
    const closed = new Set(locked.map((path) => join(dir, Buffer.from(path, "latin1").toString("utf8")).normalize().toLowerCase()));
    const top = await isTop(dir);
    const todo = [""];
    for (let below = todo.pop(); below !== undefined; below = todo.pop()) {
        const here = join(dir, below);
        const found = await readdir(here, { withFileTypes: true }).catch((error: unknown) => {
            if (closed.has(here.normalize().toLowerCase())) {
                return [];
            }
            throw error;
        });
        const names = new Set([...(top && below === "" ? ["."] : []), ...found.map((entry) => entry.name)]);
        const inside = (name: string): string => (below === "" ? name : `${below}/${name}`);
        for (const entry of found.filter(({ name }) => !skip(inside(name)))) {
            count.entries += entry.isFile() || entry.isDirectory() || entry.isSymbolicLink() ? 1 : 0;
            count.sidecars += entry.name.startsWith("._") && names.has(entry.name.slice(2)) ? 1 : 0;
            if (entry.isDirectory()) {
                todo.push(inside(entry.name));
            }
        }
    }
    return count;
}

/**
 * How many of the `listed` entries a finished transfer went through are not in
 * `dir` because the disk gave two of them the same name, 0 when none are.
 * `absent` of them are missing for a reason rsync did report. Below zero when
 * `dir` has that many entries too many, which rsync should have deleted.
 *
 * `locked` is for when `listed` has everything that is only in `dir` too, also
 * the files that macOS made: the source paths that could not be read, as byte
 * strings. A folder among them may be locked in `dir` as well. What `skip` says
 * is not counted, so it may not be in `listed` either.
 *
 * On a disk that ignores case - every ordinary Mac volume, exFAT, most SMB
 * shares - `README` and `readme` from a Linux source land in one file: rsync
 * writes one over the other and exits 0, and the snapshot called itself
 * complete with a file missing and another holding the wrong content. rsync
 * never notices, but its own file count and the disk disagree. A Mac does the
 * same to the two ways an accent can be written, even on a disk that keeps case
 * apart, so there the disk is always counted.
 *
 * ponytail: says how many, not which - that takes the source's full file list.
 * The docs have the command that lists them.
 */
export async function mergedNames(dir: string, listed: number, absent = 0, locked?: readonly string[], skip: SkipPath = () => false): Promise<number> {
    const mac = process.platform === "darwin";
    try {
        if (!mac && !(await ignoresCase(dir))) {
            return 0;
        }
        const { entries, sidecars } = await countEntries(dir, locked ?? [], skip);
        // Files that macOS made itself hide exactly as many merged ones - but a
        // server that Macs save to is full of ones that came with the source.
        const madeByMac = locked === undefined && sidecars > 0 && (await mayHaveSidecars(dir)) && (entries > listed || (await hasSidecar(dir)));
        return listed - absent - (madeByMac ? entries - sidecars : entries);
    } catch {
        // A directory in the copy that this user may not list: no count, no claim.
        return 0;
    }
}

/**
 * Run `fn` with the rsync options that leave out of a copy FROM `dir` the
 * `._name` files in which macOS keeps attributes there: none, unless the disk
 * under it needs such files. rsync reads those attributes through `name`; as
 * files of their own they are litter, and nobody may read THEIR attributes.
 *
 * A `._name` with no `name` next to it is not one of them. It came with the
 * source - a Linux server that Macs save to is full of those - and a pattern
 * for all of them left it out of a restore without a word.
 */
export async function withoutSidecars<T>(dir: string, fn: (options: string[]) => Promise<T>): Promise<T> {
    if (!(await hasSidecar(dir))) {
        return fn([]);
    }
    const root = Buffer.from(`${dir}/`).toString("latin1");
    const own: string[] = [];
    const todo = [""];
    for (let below = todo.pop(); below !== undefined; below = todo.pop()) {
        const found = await readdir(Buffer.from(root + below, "latin1"), { withFileTypes: true, encoding: "latin1" }).catch(() => []);
        const names = new Set(found.map((entry) => entry.name));
        own.push(...[...names].filter((name) => name.startsWith("._") && !names.has(name.slice(2))).map((name) => below + name));
        todo.push(...found.filter((entry) => entry.isDirectory()).map((entry) => `${below}${entry.name}/`));
    }
    return withRuleFile([...own.map((path) => `+ ${exactly(path)}`), "- ._*"], (file) => fn(["--from0", `--filter=merge ${file}`]));
}
