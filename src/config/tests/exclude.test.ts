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
        [["keep/", "+ keep"], 1],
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
        // Every folder is let in, for the files that another one keeps.
        [["+ u*/", "*"], 0],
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

    it.each<[string[], number, ShutOut]>([
        [["*.log", "+ keep.log"], 1, { by: "*.log", folder: null, write: ["+ keep.log"] }],
        [["- *.log", "+ keep.log"], 1, { by: "- *.log", folder: null, write: ["+ keep.log"] }],
        [["keep?log", "+ a/keep.log"], 1, { by: "keep?log", folder: null, write: ["+ a/keep.log"] }],
        [["/keep.log", "+ keep.log"], 1, { by: "/keep.log", folder: null, write: ["+ /keep.log"] }],
        [["cache/", "+ cache/"], 1, { by: "cache/", folder: null, write: ["+ cache/"] }],
        [["up/***", "+ up/a"], 1, { by: "up/***", folder: "up", write: ["+ up/", "+ up/a", "up/*"] }],
        [["up/**", "+ up/a"], 1, { by: "up/**", folder: null, write: ["+ up/a"] }],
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
        [["+ up/", "*"], 0, { by: "*", folder: null, emptied: true, write: ["+ up/***"] }],
        [["+ /up/", "+ /b/", "/*", "/up/**"], 0, { by: "/up/**", folder: null, emptied: true, write: ["+ /up/***"] }],
        [["+ up/", "/up/*"], 0, { by: "/up/*", folder: null, emptied: true, write: ["+ /up/***"] }],
        [["+ up/", "+ .zshrc", "+ /b/c", "*"], 0, { by: "*", folder: null, emptied: true, write: ["+ up/***"] }],
        // "*/" keeps the files at the top, and what lets every folder in and leaves their files out has to say so of those too.
        [["*/", "+ **/*.pdf"], 1, { by: "*/", folder: "**", write: [] }],
        [["**/up/**", "+ **/up/in/**"], 1, { by: "**/up/**", folder: "**/up/in", write: ["+ **/up/in/", "+ **/up/in/**", "**/up/in/*"] }],
        // The first one about it decides, also about the folder.
        [["u*/", "+ up/", "+ up/a"], 2, { by: "u*/", folder: "up", write: ["+ up/", "+ up/a", "up/*"] }],
    ])("says what leaves the exception out, and what to write: %j", (list, index, says) => {
        expect(at(list, index)).toEqual(says);
    });
});
