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

/** Why an exception keeps nothing, or not what is in the folder, and the patterns that do keep it. */
export interface ShutOut {
    /** The pattern that leaves it out. */
    by: string;
    /** The folder above it that `by` leaves out, or null when it is about the thing itself. */
    folder: string | null;
    /** Whether the folder itself is kept, but `by` leaves out what is in it: "+ Documents/" in front of "*" saved an empty folder. */
    emptied?: true;
    /** What to write as well when it is `emptied`, and instead of it otherwise. Empty when no short list does it. */
    write: string[];
    /** The pattern to write that in front of. Not at the start of the list: other patterns there leave out what they should. */
    at: string;
}

/** Something in a folder, with a name that no pattern has but those that take any name. Long, because "?" is any one sign. */
const ANYTHING = "\u0001".repeat(40);

/**
 * What keeps `kept` out of the backup, or null when nothing in the list does. `before` are the patterns in front of the
 * exception, `all` is the whole list. ponytail: nothing is said about a pattern with `[ ]` or `\` in it, here or there,
 * and `write` is not for a list with a `!` in it, which cancels everything before it. Nor about "/var/cache/" next to
 * "+ cache/keep/": there can be another folder of that name. And no `write` for an exception that begins with a folder at any depth. Of two
 * exceptions that both have a `*` in a folder, one can still keep empty folders without a word.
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
    /** Whether all that is directly in a folder is kept: a list of folders written like that saved the folders in those empty. */
    const isContent = /[^/]\/\*$/.test(kept);
    /** The folder that `kept` is about, if it is one: a name without a slash behind it can be that of a file. */
    const whole = isContent ? path.slice(0, -2) : path;
    /** Whether its last part stands for any name: a folder like that is let in for the sake of what is below it, and no more is said of it. */
    const isAnyName = /[*?]/.test(whole.split("/").pop() as string);
    /** Whether an exception is for something in that folder: then it is there to let rsync in, and is as good as empty on purpose. */
    const isFor = (rule: string, by: string): boolean => {
        const bare = rule.slice(2).replace(/^\//, "");
        const [first, ...rest] = bare.split("/");
        const anywhere = !rule.endsWith("/") && !rule.startsWith("+ /") && (/[*?]/.test(first) || (rest.length === 0 && by.replace(/\/$/, "").includes("/")));
        return rule.startsWith("+ ") && rule !== `+ ${kept}` && (anywhere || (bare !== `${whole}/` && isAbout(`/${whole}/**`, bare)));
    };
    /** Something in there that rsync only gets to when it may look into the folder. */
    const within = isContent ? `${whole}/${ANYTHING}/${ANYTHING}` : `${whole}/${ANYTHING}`;
    /** The pattern that leaves that out. A `+ *` with a slash is how all folders are let in, and says nothing of the files. */
    const emptiedBy =
        (isAnyName && !kept.endsWith("/")) || (isContent && against(all, `${whole}/${ANYTHING}`, true) !== undefined) ? undefined : (against(all, within, false) ?? against(all, within, true));
    const isEmptied = emptiedBy !== undefined && !all.some((rule) => isFor(rule, emptiedBy));
    /** Those that leave out the files or the folders in it, when that is so. */
    const inside = isEmptied ? [against(all, within, false), against(all, within, true)] : [];
    const firstOf = (rules: (string | undefined)[]): string => all.find((rule) => rules.includes(rule)) as string;
    const top = folders.findIndex((folder) => against(all, folder, true) !== undefined);
    // "+ .zshrc" and "+ keep.log" are files, most likely: a warning at every command about a list that is right is one too many.
    const isFolder = kept.endsWith("/") || !parts[parts.length - 1].includes(".");
    const by = top === -1 ? (against(before, path, false) ?? (isFolder && (kept.endsWith("/") || !/[*?]/.test(parts[parts.length - 1])) ? against(before, path, true) : undefined)) : against(all, folders[top], true);
    if (by === undefined) {
        const anchor = kept.startsWith("/") || /^(- )?\//.test(emptiedBy ?? "") ? "/" : "";
        return isEmptied && isFolder && !isAnyName ? { by: emptiedBy, folder: null, emptied: true, write: [`+ ${anchor}${whole}/***`], at: firstOf([against(all, path, true), ...inside]) } : null;
    }
    const shut = top === -1 ? [] : folders.slice(top);
    // From the top of the source when one of the two is: another folder of that name is not meant.
    const root = kept.startsWith("/") || /^(- )?\//.test(by) ? "/" : "";
    /** Those that the list has to let rsync into: `/***` does that for the last one. */
    const above = isContent ? shut.filter((folder) => folder !== whole) : shut;
    return {
        by,
        folder: shut[0] ?? null,
        // `**` with `/*` behind it is about the files at the top as well, and those had been kept.
        write: kept.startsWith("**/") || shut.some((folder) => folder.endsWith("**"))
            ? []
            : [
                  ...above.map((folder) => `+ ${root}${folder}/`),
                  ...(isContent || kept.endsWith("/") ? [] : [`+ ${root}${path}`]),
                  ...(isContent || isEmptied ? [`+ ${root}${whole}/***`] : kept.endsWith("/") ? [`+ ${root}${path}/`] : []),
                  ...above.reverse().map((folder) => `${root}${folder}/*`),
              ],
        // All that leaves one of the folders out, or the thing itself.
        at: firstOf([...shut.map((folder) => against(all, folder, true)), against(all, path, true), ...inside, by]),
    };
}
