import { describe, expect, it } from "vitest";

import { type ShutOut, shutOut } from "../internal/exclude.js";

/** `shutOut` for the exception at `index` of a whole list. */
const at = (list: string[], index: number) => shutOut(list[index].slice(2), list.slice(0, index), list);

describe("shutOut", () => {
    it.each<[string[], number]>([
        [["+ keep.log", "*.log"], 0],
        [["*.tmp", "+ keep.log"], 1],
        // What it says to write is right, also with the rest of the list behind it.
        [["+ up/", "+ up/a", "up/*", "up/"], 1],
        [["+ up/in/", "up/*"], 0],
        [["+ */", "+ *.js", "*"], 1],
        // For folders only, and this is a file.
        // Cancelled.
        [["*.log", "!", "+ keep.log"], 2],
        // Not at the top.
        [["/keep.log/", "+ a/keep.log"], 1],
        [["/b", "+ /a/b"], 1],
        // The folder is there for something in it, or for all of it.
        [["+ up/", "+ up/in/a", "up/**"], 0],
        [["+ up/", "+ *.js", "*"], 0],
        [["+ up/", "+ c.db", "up/*"], 0],
        [["+ up/", "+ up/***", "*"], 0],
        [["+ up/", "*.log"], 0],
        // Files, most likely, or a folder of which something is kept, or whose folders are left out by name.
        [["+ .zshrc", "+ keep.log", "*"], 0],
        [["+ .zshrc", "+ keep.log", "*"], 1],
        [["+ up", "+ up/in/***", "*"], 0],
        [["+ up", "*.log"], 0],
        [["+ up/", "+ up/*", "+ up/in/***", "*"], 1],
        [["+ up/", "- up/*/", "+ up/*", "*"], 2],
        [["+ up/***", "*"], 0],
        [["+ up/*", "*.log"], 0],
        // Only names of one or two signs.
        [["+ up/", "?", "??"], 0],
        // What is meant can be a file, by a dot in its name, or many things.
        [["conf.d/", "+ conf.d"], 1],
        [["up/", "+ u*"], 1],
        [["+ /*", "up/"], 0],
        // Every folder is let in, for the files that another one keeps.
        [["+ */", "*"], 0],
        [["+ **/", "*"], 0],
        [["+ *", "*"], 0],
        [["+ *.jpg", "*"], 0],
        [["+ up/", "+ up/*/", "+ up/*/in/***", "up/*/*", "*"], 1],
        [["+ u*/", "+ *.jpg", "*"], 0],
        // Nothing is said about what is not understood.
        [["[ab].log", "+ a.log"], 1],
        [["*.log", "+ [ab].log"], 1],
        [["a\\*", "+ a*"], 1],
        // Signs that a regular expression would take for its own.
        [["a.log", "+ axlog"], 1],
        [["a+(b)", "+ aab"], 1],
    ])("nothing keeps the exception out: %j", (list, index) => {
        expect(at(list, index)).toBeNull();
    });

    it.each<[string[], number, Omit<ShutOut, "at"> & { at?: string }]>([
        [["*.log", "+ keep.log"], 1, { by: "*.log", folder: null, write: ["+ keep.log"] }],
        [["- *.log", "+ keep.log"], 1, { by: "- *.log", folder: null, write: ["+ keep.log"] }],
        [["keep?log", "+ a/keep.log"], 1, { by: "keep?log", folder: null, write: ["+ a/keep.log"] }],
        [["/keep.log", "+ keep.log"], 1, { by: "/keep.log", folder: null, write: ["+ /keep.log"] }],
        [["cache/", "+ cache/"], 1, { by: "cache/", folder: null, write: ["+ cache/"] }],
        [["up/***", "+ up/a"], 1, { by: "up/***", folder: "up", write: ["+ up/", "+ up/a", "+ up/a/***", "up/*"] }],
        [["up/**", "+ up/a"], 1, { by: "up/**", folder: null, write: ["+ up/a", "+ up/a/***"] }],
        [["**/in/", "+ in/a"], 1, { by: "**/in/", folder: "in", write: ["+ in/", "+ in/a", "in/*"] }],
        // In front of it as well: rsync never gets there.
        [["+ up/a", "up/"], 0, { by: "up/", folder: "up", write: ["+ up/", "+ up/a", "up/*"] }],
        [["+ /up/a", "up"], 0, { by: "up", folder: "up", write: ["+ /up/", "+ /up/a", "/up/*"] }],
        [["+ up/a", "/up"], 0, { by: "/up", folder: "up", write: ["+ /up/", "+ /up/a", "/up/*"] }],
        [["+ a/b/c/", "a/b/"], 0, { by: "a/b/", folder: "a/b", write: ["+ a/b/", "+ a/b/c/", "a/b/*"] }],
        [["+ a/b/c", "a"], 0, { by: "a", folder: "a", write: ["+ a/", "+ a/b/", "+ a/b/c", "a/b/*", "a/*"] }],
        [["!", "+ up/a", "up/"], 1, { by: "up/", folder: "up", write: ["+ up/", "+ up/a", "up/*"] }],
        // A whole folder: rsync also asks about everything in it.
        [["up/***", "+ up/in/"], 1, { by: "up/***", folder: "up", write: ["+ up/", "+ up/in/***", "up/*"] }],
        [["up/**", "+ up/in/"], 1, { by: "up/**", folder: null, write: ["+ up/in/***"] }],
        // Its folders are left out, and it had been meant as a whole.
        [["*/", "+ up/"], 1, { by: "*/", folder: null, write: ["+ up/***"] }],
        [["+ up/", "*/"], 0, { by: "*/", folder: null, emptied: true, write: ["+ up/***"] }],
        [["+ up/", "+ /*.js", "*"], 0, { by: "*", folder: null, emptied: true, write: ["+ up/***"] }],
        [["*", "+ up/"], 1, { by: "*", folder: null, write: ["+ up/***"] }],
        // A folder per year: each of them was there, and empty, under "Success".
        [["+ Photos 20*/", "*"], 0, { by: "*", folder: null, emptied: true, write: ["+ Photos 20*/***"], at: "*" }],
        [["+ Photos 20*", "*"], 0, { by: "*", folder: null, emptied: true, write: ["+ Photos 20*/***"], at: "*" }],
        [["+ up/Photos 20*", "up/", "*"], 0, { by: "up/", folder: "up", write: ["+ up/", "+ up/Photos 20*", "+ up/Photos 20*/***", "up/*"], at: "up/" }],
        [["+ Photos 202?/", "+ a.txt", "*"], 0, { by: "*", folder: null, emptied: true, write: ["+ Photos 202?/***"], at: "*" }],
        // Files, most likely: nothing is said of what would be in a folder of such a name.
        [["+ up/*.jpg", "up/", "*"], 0, { by: "up/", folder: "up", write: ["+ up/", "+ up/*.jpg", "up/*"], at: "up/" }],
        // In front of what leaves out the content as well, or the folder is there and empty.
        [["up/in/*", "up/", "+ up/in/"], 2, { by: "up/", folder: "up", write: ["+ up/", "+ up/in/***", "up/*"], at: "up/in/*" }],
        [["+ up/", "*"], 0, { by: "*", folder: null, emptied: true, write: ["+ up/***"] }],
        [["+ /up/", "+ /b/", "/*", "/up/**"], 0, { by: "/up/**", folder: null, emptied: true, write: ["+ /up/***"] }],
        [["+ up/", "/up/*"], 0, { by: "/up/*", folder: null, emptied: true, write: ["+ /up/***"] }],
        [["+ up/", "+ .zshrc", "+ /b/c", "*"], 0, { by: "*", folder: null, emptied: true, write: ["+ up/***"] }],
        // "*/" keeps the files at the top, and what lets every folder in and leaves their files out has to say so of those too.
        [["*/", "+ **/*.pdf"], 1, { by: "*/", folder: "**", write: [] }],
        // What it said to write lost the very folder in a longer list.
        [["**/up/**", "+ **/up/in/**"], 1, { by: "**/up/**", folder: "**/up/in", write: [] }],
        // A name without a slash can be that of a folder, and that one was empty in every backup.
        [["*", "+ up"], 1, { by: "*", folder: null, write: ["+ up", "+ up/***"] }],
        [["*", "+ .zshrc"], 1, { by: "*", folder: null, write: ["+ .zshrc", "+ .zshrc/***"] }],
        [["*", "+ a/up"], 1, { by: "*", folder: "a", write: ["+ a/", "+ a/up", "+ a/up/***", "a/*"] }],
        [["+ up", "+ b", "+ .zshrc", "*"], 0, { by: "*", folder: null, emptied: true, write: ["+ up/***"] }],
        [["+ /up", "*"], 0, { by: "*", folder: null, emptied: true, write: ["+ /up/***"] }],
        [["+ a/", "+ a/up", "*"], 1, { by: "*", folder: null, emptied: true, write: ["+ a/up/***"] }],
        [["+ up", "up/*"], 0, { by: "up/*", folder: null, emptied: true, write: ["+ up/***"] }],
        // What is directly in a folder: the folders there were empty.
        [["+ up/*", "*"], 0, { by: "*", folder: "up", write: ["+ up/***"] }],
        [["+ /up/*", "*"], 0, { by: "*", folder: "up", write: ["+ /up/***"] }],
        [["+ a/up/*", "*"], 0, { by: "*", folder: "a", write: ["+ a/", "+ a/up/***", "a/*"] }],
        [["*", "+ u*/*"], 1, { by: "*", folder: "u*", write: ["+ u*/***"] }],
        [["up/", "+ up/*"], 1, { by: "up/", folder: "up", write: ["+ up/***"] }],
        [["+ up/", "+ up/*", "*"], 1, { by: "*", folder: null, emptied: true, write: ["+ up/***"] }],
        [["+ up/", "+ up/*", "/*", "up/*/*"], 1, { by: "up/*/*", folder: null, emptied: true, write: ["+ up/***"] }],
        // Every folder is let in, and the files in this one are not.
        [["+ */", "+ up/", "*"], 1, { by: "*", folder: null, emptied: true, write: ["+ up/***"] }],
        // In front of the first one that leaves any of it out, and not of what leaves out something else.
        [["*.tmp", "a/b", "a/", "+ a/b/c.db"], 3, { by: "a/", folder: "a", write: ["+ a/", "+ a/b/", "+ a/b/c.db", "a/b/*", "a/*"], at: "a/b" }],
        [["up/", "+ a/up", "*/"], 1, { by: "*/", folder: "a", write: ["+ a/", "+ a/up", "+ a/up/***", "a/*"], at: "up/" }],
        [["*/", "+ up", "*"], 1, { by: "*/", folder: null, write: ["+ up", "+ up/***"] }],
        // A `.gitignore` with "+ " for each "!": the folder was in no backup, and nothing was said.
        [["build/", "+ tools/build"], 1, { by: "build/", folder: null, write: ["+ tools/build"] }],
        [["/cache/", "+ cache"], 1, { by: "/cache/", folder: null, write: ["+ /cache"] }],
        [["up/cache/", "*", "+ up/"], 2, { by: "*", folder: null, write: ["+ up/***"] }],
        // The first one about it decides, also about the folder.
        [["u*/", "+ up/", "+ up/a"], 2, { by: "u*/", folder: "up", write: ["+ up/", "+ up/a", "up/*"] }],
    ])("says what leaves the exception out, and what to write: %j", (list, index, says) => {
        expect(at(list, index)).toEqual({ at: says.by, ...says });
    });
});
