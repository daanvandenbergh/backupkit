/**
 * The single spawn choke point. This is the ONLY module in the codebase that
 * imports node:child_process (a guard test enforces it). Every external
 * process runs as an argv array with `shell: false`, a minimal explicit
 * environment, and an optional timeout. The `stdio: "inherit"` variant exists
 * solely for the CLI's service/logs passthrough (no timeout there by
 * convention; still argv arrays, still no shell).
 */

import { spawn } from "node:child_process";

import { neverWait } from "../shared/terminal.js";

/** Options for one process execution. */
export interface ExecOptions {
    /**
     * The COMPLETE child environment - never merged with process.env. Omit to
     * use `minimalEnv()` (PATH, HOME if set, LC_ALL=C). Callers add exactly
     * the variables the spec assigns them (e.g. one SSH_AUTH_SOCK).
     */
    env?: Record<string, string>;
    /**
     * Kill the child after this many milliseconds: SIGTERM first, SIGKILL 2 s
     * later if it lingers. Omit for no timeout (the documented service/logs
     * passthrough case).
     */
    timeoutMs?: number;
    /**
     * "pipe" (default): stdin ignored, stdout/stderr captured into the
     * result. "inherit": the child shares this process's stdio; the result's
     * stdout/stderr are empty strings.
     */
    stdio?: "pipe" | "inherit";
    /** Child working directory. Default: this process's cwd. */
    cwd?: string;
    /**
     * Abort signal for graceful engine shutdown: on abort the child gets
     * SIGTERM, then SIGKILL 10 s later if it lingers. A signal that is
     * already aborted kills the child right after spawn. The result still
     * resolves normally (with the terminating signal) - abort is not an
     * error at this layer; the caller's classifier judges the outcome.
     */
    signal?: AbortSignal;
    /**
     * Stop the child, in the same way, once this is true for a part of its
     * stderr: for a child that repeats itself and never ends. A part is what
     * arrives at a time, so a line that comes only once can be missed. What
     * the child prints after that is not kept.
     */
    stopOn?: (part: string) => boolean;
    /**
     * What a stderr line says, of one that a child can say of every file, or null
     * for any other line. Only the first FEW_LINES of each kind are kept. A hundred
     * thousand of them filled the whole capture, and nobody could read what else it had said.
     */
    fewOf?: (line: string) => string | null;
    /**
     * Do not keep this process running for the child: it ends when all else is
     * done, whether the child has or not. For one that may never end, not even
     * by SIGKILL. Its output is not captured.
     */
    background?: boolean;
    /**
     * Override the per-stream capture cap (see MAX_CAPTURED_CHARS). The
     * transfer raises it, because it judges the WHOLE of rsync's stderr; tests
     * lower it to prove the cap without allocating hundreds of megabytes.
     */
    maxCapturedChars?: number;
}

/** Outcome of one process execution. */
export interface ExecResult {
    /** Exit code, or null when the child was killed by a signal. */
    exitCode: number | null;
    /** Terminating signal, or null when the child exited normally. */
    signal: NodeJS.Signals | null;
    /** Captured stdout ("" in inherit mode). */
    stdout: string;
    /** Captured stderr ("" in inherit mode). */
    stderr: string;
    /** True when the timeout fired and backupkit killed the child. */
    timedOut: boolean;
    /** Wall-clock duration of the child in milliseconds. */
    durationMs: number;
    /** True when captured stdout or stderr hit the capture cap and was truncated. */
    truncated: boolean;
}

/**
 * Per-stream capture cap, in JS string units (~1 MiB of ASCII). A hostile
 * remote's rsync stderr flows through ssh into this pipe, and an unbounded
 * `stdout += chunk` past V8's ~512 MB string limit throws RangeError INSIDE a
 * 'data' listener - outside the promise body, with no uncaughtException handler
 * anywhere - which kills the daemon into a restart loop. Long before that a
 * several-hundred-MB heap string invites the OOM killer. Every caller but the
 * transfer reads only the last 2 KiB of stderr and a small leading stats block
 * of stdout, so this window is orders of magnitude more than they need.
 */
const MAX_CAPTURED_CHARS = 1024 * 1024;

/** How many of the lines of each kind that `ExecOptions.fewOf` tells are kept. */
const FEW_LINES = 100;

/** How many kinds there can be. The other machine writes these lines, and could go on with new ones for ever. */
const FEW_KINDS = 100;

/** The longest line that `ExecOptions.fewOf` can be about. One that never ends must not be looked through again with every part of it. */
const LINE_MAX_CHARS = 64 * 1024;

/**
 * The minimal default child environment: PATH and HOME copied from this
 * process (HOME only when set) plus LC_ALL=C for locale-stable tool output.
 */
export function minimalEnv(): Record<string, string> {
    const env: Record<string, string> = { LC_ALL: "C" };
    if (process.env.PATH !== undefined) {
        env.PATH = process.env.PATH;
    }
    if (process.env.HOME !== undefined) {
        env.HOME = process.env.HOME;
    }
    return env;
}

/**
 * How long to keep draining stdout/stderr after the direct child has exited.
 * The pipes normally reach EOF within milliseconds of the exit; only a
 * grandchild that inherited them keeps them open longer, and such a
 * descendant must never defeat the timeout/abort contract or delay the
 * result indefinitely - so the outcome settles on the child's own exit plus
 * this bounded grace, not on pipe EOF.
 */
const STREAM_DRAIN_MS = 500;

/**
 * Spawn `bin` with the given argv array and resolve with its outcome.
 * `shell: false` always; the returned promise rejects only when the process
 * cannot be spawned at all (e.g. ENOENT) - every other outcome, including
 * non-zero exits, signals, and timeouts, resolves with an ExecResult for the
 * caller's classifier to judge. The result settles when the DIRECT child
 * exits (plus a short output-drain grace): a grandchild holding the stdio
 * pipes can neither stall the promise past the timeout nor turn a finished
 * run into a fabricated `timedOut`.
 */
export function exec(bin: string, args: readonly string[], options: ExecOptions = {}): Promise<ExecResult> {
    const start = Date.now();
    const stdioMode = options.stdio ?? "pipe";
    /** `setTimeout`, that does not keep this process running for a `background` child. */
    const later = (work: () => void, ms: number): NodeJS.Timeout => {
        const timer = setTimeout(work, ms);
        return options.background === true ? timer.unref() : timer;
    };
    return new Promise((resolve, reject) => {
        const child = spawn(bin, args, {
            shell: false,
            cwd: options.cwd,
            env: options.env ?? minimalEnv(),
            stdio: options.background === true ? "ignore" : stdioMode === "pipe" ? ["ignore", "pipe", "pipe"] : "inherit",
        });
        if (options.background === true) {
            child.unref();
        }

        let stdout = "";
        let stderr = "";
        /** What of a line has arrived, for `fewOf`. */
        let half = "";
        /** How many lines of each kind that `fewOf` tells have come. */
        const few = new Map<string, number>();
        /** Whether there have been enough lines of the kind of this one. */
        const enough = (line: string): boolean => {
            const kind = options.fewOf?.(line) ?? null;
            const count = few.get(kind ?? "") ?? 0;
            if (kind === null || (count === 0 && few.size >= FEW_KINDS)) {
                return false;
            }
            few.set(kind, count + 1);
            return count >= FEW_LINES;
        };
        let truncated = false;
        let stopped = false;
        const cap = options.maxCapturedChars ?? MAX_CAPTURED_CHARS;
        let timedOut = false;
        let exited = false;
        let termTimer: NodeJS.Timeout | null = null;
        let killTimer: NodeJS.Timeout | null = null;
        let abortKillTimer: NodeJS.Timeout | null = null;
        let drainTimer: NodeJS.Timeout | null = null;

        if (options.timeoutMs !== undefined) {
            termTimer = later(() => {
                // A child that already exited cannot time out - only the pipes are draining.
                if (exited) {
                    return;
                }
                timedOut = true;
                child.kill("SIGTERM");
                killTimer = later(() => child.kill("SIGKILL"), 2000);
            }, options.timeoutMs);
        }

        /** Add to the captured stderr, of which the end is kept. */
        const keep = (text: string): void => {
            stderr += text;
            if (stderr.length > cap) {
                stderr = stderr.slice(-cap);
                truncated = true;
            }
        };

        /** SIGTERM the child now; escalate to SIGKILL after 10 s if it lingers. */
        const onAbort = (): void => {
            if (abortKillTimer !== null) {
                return;
            }
            child.kill("SIGTERM");
            abortKillTimer = later(() => child.kill("SIGKILL"), 10_000);
        };
        const signal = options.signal;
        if (signal !== undefined) {
            if (signal.aborted) {
                onAbort();
            } else {
                signal.addEventListener("abort", onAbort, { once: true });
            }
        }

        /** Clear every pending timer and detach the abort listener. */
        const cleanup = (): void => {
            if (termTimer !== null) clearTimeout(termTimer);
            if (killTimer !== null) clearTimeout(killTimer);
            if (abortKillTimer !== null) clearTimeout(abortKillTimer);
            signal?.removeEventListener("abort", onAbort);
            if (stdioMode === "inherit") {
                neverWait();
            }
        };

        /** Resolve with the child's outcome (idempotent: the promise ignores later calls). */
        const settle = (exitCode: number | null, exitSignal: NodeJS.Signals | null): void => {
            cleanup();
            if (drainTimer !== null) clearTimeout(drainTimer);
            // A grandchild that outlives it (what ssh starts for a ProxyCommand)
            // holds the other end, and an open pipe keeps this process running.
            child.stdout?.destroy();
            child.stderr?.destroy();
            keep(half);
            resolve({
                exitCode,
                signal: exitSignal,
                stdout,
                stderr,
                timedOut,
                durationMs: Date.now() - start,
                truncated,
            });
        };

        // Capture is bounded per stream (MAX_CAPTURED_CHARS): stdout keeps the
        // HEAD (rsync's stats block comes early), stderr keeps the TAIL (the
        // error and the classification needles come last).
        child.stdout?.setEncoding("utf8");
        child.stdout?.on("data", (chunk: string) => {
            if (stdout.length >= cap) {
                truncated = true;
                return;
            }
            stdout += chunk;
            if (stdout.length > cap) {
                stdout = stdout.slice(0, cap);
                truncated = true;
            }
        });
        child.stderr?.setEncoding("utf8");
        child.stderr?.on("data", (chunk: string) => {
            if (stopped) {
                return;
            }
            if (options.fewOf === undefined) {
                keep(chunk);
            } else {
                const lines = (half + chunk).split("\n");
                half = lines.pop() as string;
                keep(lines.filter((line) => !enough(line)).map((line) => `${line}\n`).join(""));
                if (half.length > LINE_MAX_CHARS) {
                    keep(half);
                    half = "";
                }
            }
            if (options.stopOn?.(chunk) === true) {
                stopped = true;
                onAbort();
            }
        });

        child.on("error", (error) => {
            cleanup();
            reject(error);
        });

        // The direct child's exit is the authoritative end of the run: stop the
        // timeout/abort machinery and give the output pipes a bounded drain
        // window. 'close' (pipe EOF) settles immediately when it arrives first.
        child.on("exit", (exitCode, exitSignal) => {
            exited = true;
            cleanup();
            drainTimer = later(() => settle(exitCode, exitSignal), STREAM_DRAIN_MS);
        });

        child.on("close", (exitCode, exitSignal) => {
            settle(exitCode, exitSignal);
        });
    });
}
