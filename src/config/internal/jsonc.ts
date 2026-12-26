/**
 * The single JSONC reader (security invariant 13): a hand-rolled
 * recursive-descent parser for RFC 8259 JSON plus exactly three tolerances -
 * `//` line comments, `/* *\/` block comments (non-nesting), and one optional
 * trailing comma before `}`/`]`. Two strictness upgrades over JSON.parse:
 * duplicate keys are fatal (naming both lines) and nesting depth caps at 64.
 * Objects are insertion-ordered Maps; every node carries its 1-based line AND
 * the file it came from, so a tree assembled from several files by
 * `include.ts` still reports each error against the file that wrote it.
 * Pure - no fs. Parse errors are ConfigErrors shaped
 * `<file>:<line>:<col>: <problem>`.
 */

import { ConfigError } from "../../shared/errors.js";

/** An object node: insertion-ordered entries. */
export interface JsoncObjectNode {
    /** Node discriminator. */
    kind: "object";
    /** 1-based line of the opening brace. */
    line: number;
    /** Absolute path of the file this node was parsed from (an include makes one tree span several). */
    file: string;
    /** Entries in document order (Map preserves insertion order for any key). */
    entries: Map<string, JsoncNode>;
}

/** An array node. */
export interface JsoncArrayNode {
    /** Node discriminator. */
    kind: "array";
    /** 1-based line of the opening bracket. */
    line: number;
    /** Absolute path of the file this node was parsed from (an include makes one tree span several). */
    file: string;
    /** Element nodes in document order. */
    items: JsoncNode[];
}

/** A string literal node. */
export interface JsoncStringNode {
    /** Node discriminator. */
    kind: "string";
    /** 1-based line of the opening quote. */
    line: number;
    /** Absolute path of the file this node was parsed from (an include makes one tree span several). */
    file: string;
    /** Decoded string value. */
    value: string;
}

/** A number literal node. */
export interface JsoncNumberNode {
    /** Node discriminator. */
    kind: "number";
    /** 1-based line of the literal. */
    line: number;
    /** Absolute path of the file this node was parsed from (an include makes one tree span several). */
    file: string;
    /** Numeric value. */
    value: number;
}

/** A boolean literal node. */
export interface JsoncBooleanNode {
    /** Node discriminator. */
    kind: "boolean";
    /** 1-based line of the literal. */
    line: number;
    /** Absolute path of the file this node was parsed from (an include makes one tree span several). */
    file: string;
    /** Boolean value. */
    value: boolean;
}

/** A null literal node. */
export interface JsoncNullNode {
    /** Node discriminator. */
    kind: "null";
    /** 1-based line of the literal. */
    line: number;
    /** Absolute path of the file this node was parsed from (an include makes one tree span several). */
    file: string;
}

/** Any parsed JSONC node. */
export type JsoncNode =
    | JsoncObjectNode
    | JsoncArrayNode
    | JsoncStringNode
    | JsoncNumberNode
    | JsoncBooleanNode
    | JsoncNullNode;

/** Maximum object/array nesting depth. */
const MAX_DEPTH = 64;

/**
 * A space of a web page or a word processor, or something without any width: a hyphen that only shows at the end of a line, or a
 * sign for the direction of the text, which macOS puts around a path that is copied out of some windows. Not every character that
 * nobody sees: the ones that join letters or parts of an emoji belong in a name, and the wide space (U+3000) in a Japanese one.
 */
export const STRAY = /[\u00a0\u00ad\u061c\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/;

/** How a message names a character that nobody can see. */
export function invisible(ch: string): string {
    return `U+${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}, an invisible character`;
}

/** What to add to a message that refuses `text`, or `what` it is, which looks right when it has such a character in it: "" when it has none. */
export function strayNote(text: string, what = "it"): string {
    const stray = STRAY.exec(text)?.[0];
    return stray === undefined ? "" : ` - ${what} has ${invisible(stray)}, in it: delete that`;
}

/** Recursive-descent JSONC parser over one source text. */
class Parser {
    /** Current scan position (index into text). */
    private pos = 0;

    /** Current 1-based line number. */
    private line = 1;

    /** Position where the current line starts (for column computation). */
    private lineStart = 0;

    /** Bind the parser to its source text and reporting filename. */
    constructor(
        private readonly text: string,
        private readonly file: string,
    ) {}

    /** Current 1-based column. */
    private col(): number {
        return this.pos - this.lineStart + 1;
    }

    /** Throw a ConfigError at the given (default: current) position. */
    private fail(problem: string, line?: number, col?: number): never {
        const atLine = line ?? this.line;
        const atCol = col ?? this.col();
        throw new ConfigError(`${this.file}:${atLine}:${atCol}: ${problem}`, { file: this.file, line: atLine });
    }

    /** The character at the current position (undefined at EOF). */
    private peek(offset = 0): string | undefined {
        return this.text[this.pos + offset];
    }

    /** Consume one character, tracking line breaks, and return it. */
    private next(): string | undefined {
        const ch = this.text[this.pos];
        this.pos += 1;
        if (ch === "\n") {
            this.line += 1;
            this.lineStart = this.pos;
        }
        return ch;
    }

    /** Skip whitespace and both comment forms; comments never nest. */
    private skipTrivia(): void {
        for (;;) {
            const ch = this.peek();
            if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
                this.next();
                continue;
            }
            if (ch === "/") {
                const following = this.peek(1);
                if (following === "/") {
                    while (this.peek() !== undefined && this.peek() !== "\n") {
                        this.next();
                    }
                    continue;
                }
                if (following === "*") {
                    const openLine = this.line;
                    const openCol = this.col();
                    this.next();
                    this.next();
                    for (;;) {
                        if (this.peek() === undefined) {
                            this.fail("unterminated block comment", openLine, openCol);
                        }
                        if (this.peek() === "*" && this.peek(1) === "/") {
                            this.next();
                            this.next();
                            break;
                        }
                        this.next();
                    }
                    continue;
                }
                this.fail('unexpected character "/"');
            }
            return;
        }
    }

    /** Parse the single top-level value and require EOF after it. */
    parseDocument(): JsoncNode {
        this.skipTrivia();
        if (this.peek() === undefined) {
            this.fail("unexpected end of input - expected a value");
        }
        const value = this.parseValue(1);
        this.skipTrivia();
        if (this.peek() !== undefined) {
            this.fail(`unexpected trailing content after the top-level value: ${this.found()}`);
        }
        return value;
    }

    /** Refuse a quote that is none in JSON: a web page and a word processor make curly ones of them. */
    private refuseQuote(ch: string): void {
        if (/['\u2018-\u201f]/.test(ch)) {
            this.fail(`${ch === "'" ? "single" : "curly"} quotes are not valid JSON - use ${ch === "'" ? "" : "straight "}double quotes`);
        }
    }

    /** What stands here, for a message. With the number of a space that looks like any other one, and is none in JSON. */
    private found(): string {
        const ch = this.peek();
        return ch === undefined ? "the end of the file" : /[\s\p{Cf}]/u.test(ch) ? `${invisible(ch)} - delete it` : JSON.stringify(ch);
    }


    /** Parse any value at the given nesting depth. */
    private parseValue(depth: number): JsoncNode {
        this.skipTrivia();
        const ch = this.peek();
        if (ch === undefined) {
            this.fail("unexpected end of input - expected a value");
        }
        if (ch === "{") {
            return this.parseObject(depth);
        }
        if (ch === "[") {
            return this.parseArray(depth);
        }
        if (ch === '"') {
            return this.parseString();
        }
        this.refuseQuote(ch);
        if (ch === "+") {
            this.fail('numbers may not have a leading "+"');
        }
        if (ch === "-" || (ch >= "0" && ch <= "9")) {
            return this.parseNumber();
        }
        if (/[A-Za-z]/.test(ch)) {
            return this.parseKeyword();
        }
        this.fail(`unexpected character ${this.found()}`);
    }

    /** Parse an object, enforcing the depth cap, unique keys, and one trailing comma. */
    private parseObject(depth: number): JsoncObjectNode {
        if (depth > MAX_DEPTH) {
            this.fail(`nesting depth exceeds ${MAX_DEPTH}`);
        }
        const node: JsoncObjectNode = { kind: "object", line: this.line, file: this.file, entries: new Map() };
        const keyLines = new Map<string, number>();
        this.next();
        this.skipTrivia();
        if (this.peek() === "}") {
            this.next();
            return node;
        }
        for (;;) {
            this.skipTrivia();
            const ch = this.peek();
            if (ch === undefined) {
                this.fail('unexpected end of input - expected a key or "}"');
            }
            this.refuseQuote(ch);
            if (ch !== '"') {
                this.fail(`object keys must be double-quoted strings, but found ${this.found()}`);
            }
            const keyLine = this.line;
            const keyCol = this.col();
            const key = this.parseString().value;
            const firstLine = keyLines.get(key);
            if (firstLine !== undefined) {
                this.fail(`duplicate key "${key}" - first defined at line ${firstLine}`, keyLine, keyCol);
            }
            this.skipTrivia();
            if (this.peek() !== ":") {
                this.fail(`expected ":" after key "${key}" but found ${this.found()}`);
            }
            this.next();
            const value = this.parseValue(depth + 1);
            node.entries.set(key, value);
            keyLines.set(key, keyLine);
            this.skipTrivia();
            const sep = this.peek();
            if (sep === ",") {
                this.next();
                this.skipTrivia();
                if (this.peek() === "}") {
                    this.next();
                    return node;
                }
                continue;
            }
            if (sep === "}") {
                this.next();
                return node;
            }
            if (sep === undefined) {
                this.fail('unexpected end of input - expected "," or "}"');
            }
            this.fail(`expected "," or "}" but found ${this.found()}`);
        }
    }

    /** Parse an array, enforcing the depth cap and one trailing comma. */
    private parseArray(depth: number): JsoncArrayNode {
        if (depth > MAX_DEPTH) {
            this.fail(`nesting depth exceeds ${MAX_DEPTH}`);
        }
        const node: JsoncArrayNode = { kind: "array", line: this.line, file: this.file, items: [] };
        this.next();
        this.skipTrivia();
        if (this.peek() === "]") {
            this.next();
            return node;
        }
        for (;;) {
            node.items.push(this.parseValue(depth + 1));
            this.skipTrivia();
            const sep = this.peek();
            if (sep === ",") {
                this.next();
                this.skipTrivia();
                if (this.peek() === "]") {
                    this.next();
                    return node;
                }
                continue;
            }
            if (sep === "]") {
                this.next();
                return node;
            }
            if (sep === undefined) {
                this.fail('unexpected end of input - expected "," or "]"');
            }
            this.fail(`expected "," or "]" but found ${this.found()}`);
        }
    }

    /** Parse a double-quoted string with full JSON escape handling. */
    private parseString(): JsoncStringNode {
        const openLine = this.line;
        const openCol = this.col();
        this.next();
        let value = "";
        /** Refuse it when a word processor has made only its second quote curly: it goes on to the end of the line, or to the next string. */
        const refuseCurlyEnd = (): void => {
            if (/[\u201c-\u201f]/.test(value)) {
                this.fail("a curly quote does not end a string - use straight double quotes", openLine, openCol);
            }
        };
        for (;;) {
            const ch = this.peek();
            if (ch === undefined) {
                refuseCurlyEnd();
                this.fail("unterminated string", openLine, openCol);
            }
            if (ch === '"') {
                this.next();
                if (!/^($|[\s,:\]}]|\/[/*])/.test(this.text.slice(this.pos, this.pos + 2))) {
                    refuseCurlyEnd();
                }
                return { kind: "string", line: openLine, file: this.file, value };
            }
            if (ch === "\n" || ch === "\r") {
                refuseCurlyEnd();
                this.fail("multiline strings are not allowed - strings may not contain raw newlines");
            }
            if (ch < " ") {
                this.fail("control character in string - use \\u escapes");
            }
            if (ch === "\\") {
                this.next();
                const esc = this.peek();
                if (esc === undefined) {
                    this.fail("unterminated string", openLine, openCol);
                }
                this.next();
                switch (esc) {
                    case '"':
                        value += '"';
                        break;
                    case "\\":
                        value += "\\";
                        break;
                    case "/":
                        value += "/";
                        break;
                    case "b":
                        value += "\b";
                        break;
                    case "f":
                        value += "\f";
                        break;
                    case "n":
                        value += "\n";
                        break;
                    case "r":
                        value += "\r";
                        break;
                    case "t":
                        value += "\t";
                        break;
                    case "u": {
                        let hex = "";
                        for (let i = 0; i < 4; i += 1) {
                            const digit = this.peek();
                            if (digit === undefined || !/[0-9a-fA-F]/.test(digit)) {
                                this.fail("invalid \\u escape - expected four hex digits");
                            }
                            hex += digit;
                            this.next();
                        }
                        value += String.fromCharCode(Number.parseInt(hex, 16));
                        break;
                    }
                    default:
                        this.fail(`invalid escape sequence "\\${esc}"`);
                }
                continue;
            }
            value += ch;
            this.next();
        }
    }

    /** Parse an RFC 8259 number, rejecting hex, leading zeros, and a lone "-". */
    private parseNumber(): JsoncNumberNode {
        const startLine = this.line;
        let literal = "";
        if (this.peek() === "-") {
            literal += this.next();
        }
        const first = this.peek();
        if (first === "I") {
            this.fail("NaN and Infinity are not valid JSON");
        }
        if (first === undefined || first < "0" || first > "9") {
            this.fail("invalid number - expected a digit");
        }
        if (first === "0") {
            literal += this.next();
            const after = this.peek();
            if (after === "x" || after === "X") {
                this.fail("hex numbers are not allowed");
            }
            if (after !== undefined && after >= "0" && after <= "9") {
                this.fail("numbers may not have leading zeros");
            }
        } else {
            while (this.peek() !== undefined && this.peek()! >= "0" && this.peek()! <= "9") {
                literal += this.next();
            }
        }
        if (this.peek() === ".") {
            literal += this.next();
            if (this.peek() === undefined || this.peek()! < "0" || this.peek()! > "9") {
                this.fail('invalid number - expected digits after "."');
            }
            while (this.peek() !== undefined && this.peek()! >= "0" && this.peek()! <= "9") {
                literal += this.next();
            }
        }
        if (this.peek() === "e" || this.peek() === "E") {
            literal += this.next();
            if (this.peek() === "+" || this.peek() === "-") {
                literal += this.next();
            }
            if (this.peek() === undefined || this.peek()! < "0" || this.peek()! > "9") {
                this.fail("invalid number - expected digits in the exponent");
            }
            while (this.peek() !== undefined && this.peek()! >= "0" && this.peek()! <= "9") {
                literal += this.next();
            }
        }
        return { kind: "number", line: startLine, file: this.file, value: Number(literal) };
    }

    /** Parse true/false/null; reject NaN/Infinity and any other bare word. */
    private parseKeyword(): JsoncNode {
        const startLine = this.line;
        const startCol = this.col();
        let word = "";
        while (this.peek() !== undefined && /[A-Za-z]/.test(this.peek()!)) {
            word += this.next();
        }
        if (word === "true" || word === "false") {
            return { kind: "boolean", line: startLine, file: this.file, value: word === "true" };
        }
        if (word === "null") {
            return { kind: "null", line: startLine, file: this.file };
        }
        if (word === "NaN" || word === "Infinity") {
            this.fail("NaN and Infinity are not valid JSON", startLine, startCol);
        }
        this.fail(`unexpected token "${word}" - object keys and strings must be double-quoted`, startLine, startCol);
    }
}

/**
 * Parse JSONC source text into its node tree. `file` is used in error
 * messages only (`<file>:<line>:<col>: <problem>`). A single leading UTF-8
 * BOM (U+FEFF) is stripped first (RFC 8259 section 8.1 tolerance - editors
 * such as Windows Notepad and PowerShell's `Out-File` emit one by default).
 * Throws ConfigError on any grammar violation, duplicate key, or depth-cap
 * breach.
 */
export function parseJsonc(text: string, file: string): JsoncNode {
    const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    return new Parser(source, file).parseDocument();
}
