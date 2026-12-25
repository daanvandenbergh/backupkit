/**
 * What an exception in an `exclude` list needs before rsync acts on it.
 *
 * The first pattern that matches decides, and rsync never looks inside a folder
 * that is left out: with `uploads/` in the list, `+ uploads/customers.db` keeps
 * nothing. rsync says nothing about it, so the file was missing from every backup.
 */

/** What stands for something else in a pattern, and what a regular expression would take for that. */
const SPECIAL = /\/\*\*\*$|\*\*|\*|\?|[.+^${}()|]/g;

/** Whether `pattern` is about `path`, a path inside the source without a `/` in front. */
function isAbout(pattern: string, path: string): boolean {
    const bare = pattern.replace(/^[+-] /, "").replace(/\/$/, "");
    const inside: Record<string, string> = { "/***": "(/.*)?", "**": ".*", "*": "[^/]*", "?": "[^/]" };
    // `**/` in front stands for any folders, or none.
    const text = bare.replace(/^(\/|(\*\*\/)+)/, "").replace(SPECIAL, (sign) => inside[sign] ?? `\\${sign}`);
    return new RegExp(`${bare.startsWith("/") ? "^" : "(^|/)"}${text}$`).test(path);
}

/** Why an exception keeps nothing, and the patterns that do keep it. */
export interface ShutOut {
    /** The pattern that leaves it out. */
    by: string;
    /** The folder above it that `by` leaves out, or null when it is about the thing itself. */
    folder: string | null;
    /** What to write at the start of the list instead. */
    write: string[];
}

/**
 * What keeps `kept` out of the backup, or null when nothing in the list does. `before` are the patterns in front of the
 * exception, `all` is the whole list. ponytail: nothing is said about a pattern with `[ ]` or `\` in it, here or there,
 * and `write` is not for a list with a `!` in it, which cancels everything before it.
 */
export function shutOut(kept: string, before: readonly string[], all: readonly string[]): ShutOut | null {
    if (/[[\\]/.test(kept)) {
        return null;
    }
    const path = kept.replace(/^\//, "").replace(/\/$/, "");
    const parts = path.split("/");
    const folders = parts.slice(1).map((_, index) => parts.slice(0, index + 1).join("/"));
    /** The pattern that leaves `it` out: the first one about it, unless that is an exception. */
    const against = (rules: readonly string[], it: string, isFolder: boolean): string | undefined => {
        const first = rules.slice(rules.lastIndexOf("!") + 1).find((rule) => !/[[\\]/.test(rule) && (isFolder || !rule.endsWith("/")) && isAbout(rule, it));
        return first?.startsWith("+ ") ? undefined : first;
    };
    const top = folders.findIndex((folder) => against(all, folder, true) !== undefined);
    const by = top === -1 ? against(before, path, kept.endsWith("/")) : against(all, folders[top], true);
    if (by === undefined) {
        return null;
    }
    const shut = top === -1 ? [] : folders.slice(top);
    // From the top of the source when one of the two is: another folder of that name is not meant.
    const root = kept.startsWith("/") || /^(- )?\//.test(by) ? "/" : "";
    return {
        by,
        folder: shut[0] ?? null,
        write: [...shut.map((folder) => `+ ${root}${folder}/`), `+ ${root}${kept.replace(/^\//, "")}`, ...shut.reverse().map((folder) => `${root}${folder}/*`)],
    };
}
