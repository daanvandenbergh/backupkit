/**
 * The `backupkit list` command (alias `ls`): complete snapshots per target,
 * oldest first - aligned plain text, or one JSON document with --json. A pure
 * view over `Backupkit.listSnapshots()`.
 *
 * The plain-text table shows AGE rather than the creation timestamp, because
 * the snapshot name already is that timestamp. `--json` keeps `createdAt`
 * full-precision - it is the machine contract, and machines subtract.
 *
 * Each target on its own, as `run` does: one archive that cannot be opened, on a
 * disk that is not plugged in, is said on stderr and makes the exit code 1, and
 * the others are listed.
 */

import { describeError } from "../../../shared/errors.js";
import { formatEndpoint, formatUtc } from "../../../shared/format.js";
import type { SnapshotInfo } from "../../../snapshots/types.js";
import type { CliDeps } from "../context.js";
import { alignRows, parseFlags, selectTargets, timeAgo } from "../context.js";
import { COMMAND_HELP } from "../help.js";

/** The `backupkit list` command entry. */
export async function listCommand(argv: string[], deps: CliDeps): Promise<number> {
    const { values, positionals } = parseFlags(
        argv,
        { json: { type: "boolean" }, config: { type: "string" } },
        true,
    );
    if (values.help === true) {
        deps.stdout(COMMAND_HELP.list);
        return 0;
    }
    const { config, engine } = deps.loadContext(values.config as string | undefined, { json: values.json === true });
    const targets = selectTargets(positionals, config);
    const chosen = config.targets.filter((target) => targets === undefined || targets.includes(target.name));
    const archives = chosen.filter((target) => target.mode !== "mirror");
    const infos: SnapshotInfo[] = [];
    // By message: what is wrong with the config or with one disk is said once.
    const failed = new Map<string, string[]>();
    for (const { name } of archives) {
        try {
            infos.push(...(await engine.listSnapshots({ targets: [name] })));
        } catch (error) {
            // There is nobody else to go on to: the error itself decides the exit code.
            if (archives.length === 1) {
                if (values.json === true) {
                    deps.stdout("[]");
                }
                throw error;
            }
            const message = describeError(error);
            failed.set(message, [...(failed.get(message) ?? []), name]);
        }
    }
    for (const [message, names] of failed) {
        deps.stderr(`Error: could not list ${names.join(", ")}: ${message}`);
    }
    const code = failed.size === 0 ? 0 : 1;
    const unlisted = new Set([...infos.map(({ target }) => target), ...[...failed.values()].flat()]);
    const empty = archives.map(({ name }) => name).filter((name) => !unlisted.has(name));
    // The disk that it is on is away, and "no snapshots yet" was the answer to somebody who looked for a file.
    const lost = (empty.length === 0 ? [] : await engine.status({ targets: empty, onError: () => undefined }).catch(() => [])).filter(({ lastSuccessAt }) => lastSuccessAt !== null);
    const warnings = lost.map(
        ({ target, lastSuccessAt }) => `${target}: Warning: the archive is EMPTY, but this target was last backed up ${formatUtc(new Date(lastSuccessAt as string))} - is its disk mounted, or was a new archive begun there that has no backup yet?`,
    );
    if (values.json === true) {
        deps.stdout(JSON.stringify(infos, null, 2));
        warnings.forEach((line) => deps.stderr(line));
        return code;
    }
    if (targets !== undefined || archives.length === 0) {
        for (const mirror of chosen.filter((target) => target.mode === "mirror")) {
            deps.stdout(`${mirror.name}: a mirror has no snapshots, only the one live copy in ${formatEndpoint(mirror.dst)}`);
        }
    }
    if (infos.length === 0 && code === 0 && lost.length === 0) {
        if (empty.length > 0) {
            deps.stdout("No snapshots yet. Create the first one with: backupkit run");
        }
        return code;
    }
    // AGE, not a second copy of the creation time: a snapshot's NAME already IS
    // its UTC timestamp, so `2026-08-21T000000Z  2026-08-21T00:00:00Z` was two
    // columns stating one fact, and the reader had to do the subtraction that
    // matters ("how old is my newest backup?") in their head anyway. The exact
    // instant stays in `--json` as `createdAt`, which is where anything that
    // computes on it should read it from.
    const now = new Date();
    const lines = alignRows(
        ["TARGET", "SNAPSHOT", "AGE"],
        infos.map((info) => [info.target, info.name, timeAgo(info.createdAt.toISOString(), now)]),
    );
    for (const line of infos.length === 0 ? [] : lines) {
        deps.stdout(line);
    }
    // Without a word, one that was never backed up looked like one that was not asked for.
    for (const name of empty.filter((one) => !lost.some(({ target }) => target === one))) {
        deps.stdout(`${name}: no snapshots yet`);
    }
    warnings.forEach((line) => deps.stdout(line));
    // Under the table, only when there is something to say: which of these
    // must not be mistaken for a full backup when choosing one to restore.
    for (const info of infos.filter((entry) => entry.caveat !== null)) {
        deps.stdout(`${info.target}: Warning: snapshot ${info.name} is ${info.caveat}`);
    }
    return code;
}
