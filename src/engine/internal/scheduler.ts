/**
 * Scheduling (spec section 6): the pure due-ness/backoff math and the 30 s
 * foreground tick loop. Due targets run sequentially in config (document)
 * order; catch-up is exactly one run per missed window by construction of the
 * window comparison; per-target consecutive-failure backoff is derived from
 * run reports (no state file) with `min(15min * 2^(n-1), 6h)` - backoff can
 * delay a target but can NEVER stop it.
 *
 * A target that is due and not getting backed up is never allowed to go quiet:
 * whatever blocks it (failures, an unreachable server, a held lock, a full
 * disk), the loop says so when it starts and again every REMIND_MS, each time
 * with the last successful backup. Edge-only logging of those states is how a
 * target blocked behind one leaked lock went 25 days without a backup on ONE
 * warning line.
 */

import type { ResolvedTarget } from "../../config/types.js";
import type { ReachResult } from "../../ssh/reach.js";
import type { Logger } from "../../shared/logger.js";
import { describeError, isBackupkitError, isTransientFailure } from "../../shared/errors.js";
import { CLOCK_SLACK_MS, describeLastSuccess, firstFew, formatDuration, formatUtc } from "../../shared/format.js";
import { isDue, windowAnchor, windowIndex, type ScheduleSpec } from "../../shared/time.js";
import { isAhead, latestBackup, type DerivedBackoff } from "./reports.js";
import type { RunReason, RunStatus, TargetRunReport } from "../types.js";

/** Milliseconds between scheduler ticks. */
export const TICK_MS = 30_000;

/**
 * Consecutive lock-held ticks before the warn escalates to an error naming
 * `backupkit unlock`. At TICK_MS this is ten minutes - long enough that an
 * ordinary concurrent run never trips it, short enough that a target which has
 * silently stopped backing up says so on the same day.
 */
const LOCK_HELD_ESCALATE_TICKS = 20;

/** How often a target that is due but still not backed up repeats itself, at error level. */
export const REMIND_MS = 6 * 3_600_000;

/**
 * How long a server is unreachable before that is worth a line. A laptop's DNS
 * drops for a minute several times a day, and two lines per target per blip is
 * what buried the failures that mattered. A time, not a number of ticks: a tick
 * lasts as long as the backups in it, and ten of them were ten hours.
 */
const BLIP_MS = 5 * 60_000;

/** Consecutive failures from which "will retry" stops being reassuring and the line turns into an error. */
const ALARM_FAILURES = 3;

/** Backoff base delay: 15 minutes. */
const BACKOFF_BASE_MS = 15 * 60_000;

/** Backoff ceiling: 6 hours - absolute and load-bearing (backoff never stops a target). */
export const BACKOFF_CAP_MS = 6 * 3_600_000;

/** The backoff delay after `n` consecutive failures: `min(15min * 2^(n-1), 6h)`; 0 when n <= 0. */
export function backoffDelayMs(consecutiveFailures: number): number {
    if (consecutiveFailures <= 0) {
        return 0;
    }
    return Math.min(BACKOFF_BASE_MS * 2 ** (consecutiveFailures - 1), BACKOFF_CAP_MS);
}

/**
 * When the wait after `failures` failures in a row ends, the last of them at
 * `lastFailedAt` - or null when none is active. A failure dated after `now` was
 * recorded while the clock ran ahead: waiting for that date to come round
 * stopped a target for as long as the clock had been wrong. By a few minutes any
 * clock is corrected, though, and that is no reason to try every 30 seconds.
 */
export function backoffUntil(failures: number, lastFailedAt: Date | null, now: Date): Date | null {
    return failures <= 0 || lastFailedAt === null || lastFailedAt.getTime() - now.getTime() > CLOCK_SLACK_MS
        ? null
        : new Date(Math.min(lastFailedAt.getTime(), now.getTime()) + backoffDelayMs(failures));
}

/**
 * When a target is next due: now if the current window is unfulfilled, else
 * the next window's anchor - pushed out to `backoffUntil` when a failure
 * backoff is active. Pure; `newest` is when the target last fulfilled a window
 * (the newest complete snapshot's time, or - for a mirror, which writes none -
 * the start of its newest completed run), or null when it never has.
 */
export function nextDueAt(schedule: ScheduleSpec, newest: Date | null, backoffUntil: Date | null, now: Date): Date {
    const due = isDue(schedule, newest, now) ? now : windowAnchor(schedule, windowIndex(schedule, now) + 1);
    if (backoffUntil !== null && backoffUntil.getTime() > due.getTime()) {
        return backoffUntil;
    }
    return due;
}

/**
 * Whether a target has been due for longer than the scheduler ever takes to
 * say so (REMIND_MS) without a backup, or never had one. `newest` as in
 * {@link nextDueAt}; dated ahead of `now` it is a wrong clock's word and counts
 * as none.
 */
export function isOverdue(schedule: ScheduleSpec, newest: Date | null, now: Date): boolean {
    return (
        newest === null ||
        newest.getTime() - now.getTime() > CLOCK_SLACK_MS ||
        now.getTime() - windowAnchor(schedule, windowIndex(schedule, newest) + 1).getTime() > REMIND_MS
    );
}

/** One target's in-memory backoff state. */
interface BackoffState {
    /** Consecutive failed runs. */
    failures: number;
    /** `finishedAt` of the newest failed run, or null. */
    anchor: Date | null;
    /** When this target last completed a backup, as far as anything on record knows. */
    lastSuccessAt: Date | null;
    /** The part of that which was found in the archive, so that the reports need not have it, or null. */
    seenAt: Date | null;
    /** The explained error behind the newest failure on record at startup, or null. */
    lastError: string | null;
    /** When that was. Later than `anchor` when a lock or a full disk has kept it from running since. */
    lastErrorAt: Date | null;
    /** Whether the last backup is in an archive that was given up for a new one (`DerivedBackoff.startedOver`). */
    startedOver: boolean;
    /** The problem that the last backup was saved with, such as a file that could not be read, empty when it is not known here, or null. */
    flaw: string | null;
}

/** The state of a target nothing is known about. */
const NO_HISTORY: BackoffState = { failures: 0, anchor: null, lastSuccessAt: null, seenAt: null, lastError: null, lastErrorAt: null, startedOver: false, flaw: null };

/** How often a target that has its backup is looked at, in case somebody began a new archive by hand and that was cut off. */
const RELOOK_MS = 5 * 60_000;

/**
 * In-memory backoff bookkeeping, rehydrated from run reports at startup and
 * updated as each report is recorded. Every recorded failure logs ONE line
 * right after the line naming its cause, carrying the facts that line lacks:
 * when the data was last safe, how often this has failed, when it is retried.
 * It is the single chokepoint every failed run passes through, so no failure
 * path can forget to say it.
 *
 * Clearing the backoff is deliberately SILENT: it happens after the `backup
 * finished` line has already said the run succeeded.
 */
export class BackoffTracker {
    /** Per-target state. */
    private readonly state = new Map<string, BackoffState>();

    /** Targets whose run reports could not be read: that none is known does not mean that there was none. */
    private readonly unread = new Set<string>();

    /** Targets that do not wait after the failures on record, until this process has tried them itself. */
    private readonly atOnce = new Set<string>();

    /** Logger for the failure lines. */
    private readonly log: Logger;

    /** Clock. */
    private readonly now: () => Date;

    /** Construct a tracker logging through `log`. */
    constructor(log: Logger, now: () => Date = () => new Date()) {
        this.log = log;
        this.now = now;
    }

    /**
     * Take one target's state from its report history (no log lines - nothing
     * happened). A last success only the archive knew of is kept, unless it is
     * dated in the future: that one is for `prune` to delete, and once its time
     * came, its window "had its backup". What the reports used to say is not kept:
     * another process can have taken it back. Unless this process could not write
     * them (`unsaved`), and knows more than they do.
     */
    rehydrate(target: string, derived: DerivedBackoff, unsaved = false): void {
        this.unread.delete(target);
        const current = this.state.get(target) ?? NO_HISTORY;
        const seenAt = current.seenAt !== null && isAhead(current.seenAt, this.now()) ? null : current.seenAt;
        this.state.set(target, {
            failures: derived.consecutiveFailures,
            anchor: derived.lastFailedAt,
            lastSuccessAt: latestBackup(unsaved ? current.lastSuccessAt : seenAt, derived.lastSuccessAt, this.now()),
            seenAt,
            lastError: derived.lastError,
            lastErrorAt: derived.lastErrorAt,
            startedOver: derived.startedOver === true,
            flaw: derived.lastWarning,
        });
    }

    /**
     * Let a target be tried without the wait that its failures so far have
     * earned, because what they failed on may well be repaired. Their number
     * stays, and the next failure is waited out again.
     */
    tryNow(target: string): void {
        this.atOnce.add(target);
    }

    /** Whether `tryNow` was called for a target, and it was not tried since. */
    triesNow(target: string): boolean {
        return this.atOnce.has(target);
    }

    /** Note that a run has begun a new archive, or goes on with one: the last backup is in the old one. */
    startOver(target: string): void {
        this.state.set(target, { ...(this.state.get(target) ?? NO_HISTORY), startedOver: true });
    }

    /**
     * Record one finished run. Success and warning clear the failure state
     * silently and move the last success to `startedAt` (what the reports
     * record, so the time does not shift across a restart); `aborted` and
     * `skipped` change nothing.
     *
     * The level says who has to act. One or two failures with a recent backup
     * behind them are a WARNING: the retry is already scheduled. From
     * ALARM_FAILURES on - or when there is no successful backup at all - it is
     * an ERROR, because the retries are plainly not working. An `extra` run
     * by hand, in a window that has its backup, is not tried again.
     */
    record(target: string, status: RunStatus, finishedAt: Date, startedAt: Date = finishedAt, error: string | null = null, extra = false): void {
        const current = this.state.get(target) ?? NO_HISTORY;
        if (status !== "aborted" && status !== "skipped") {
            this.atOnce.delete(target);
        }
        if (status === "failed") {
            const failures = current.failures + 1;
            this.state.set(target, { ...current, failures, anchor: finishedAt, lastError: error ?? current.lastError, lastErrorAt: finishedAt });
            const delayMs = backoffDelayMs(failures);
            const alarm = this.alarming(target);
            this.log.failure(
                alarm ? "error" : "warn",
                `${alarm ? "NOT BACKED UP" : "not backed up this time"}` +
                    `${failures === 1 ? "" : `, failed ${failures} times in a row`}${extra ? ", but this schedule window has its backup" : `, next try in ${formatDuration(delayMs)}`}` +
                    ` - ${this.describeLast(target, finishedAt)}`,
                {
                    target,
                    failures,
                    ...(extra ? {} : { nextAttemptAt: formatUtc(new Date(finishedAt.getTime() + delayMs)) }),
                    lastSuccessAt: current.lastSuccessAt === null ? (this.unread.has(target) ? "unknown" : "never") : formatUtc(current.lastSuccessAt),
                },
            );
            return;
        }
        if (status === "success" || status === "warning") {
            this.state.set(target, { ...NO_HISTORY, lastSuccessAt: startedAt, seenAt: current.seenAt, flaw: status === "warning" ? (error ?? "") : null });
        }
    }

    /**
     * Note a backup found in the ARCHIVE itself. Reports are this host's own
     * memory, so a snapshot another writer made - or one older than a wiped
     * state dir - is only visible here. Never moves the time backwards.
     *
     * `fulfils` says it is the backup of the window that is open now. Then
     * nothing on record is still wrong, whoever made it: the failures are
     * forgotten, or the next dropped link would be reported as "failed 8 times
     * in a row, next try in 6h". Returns whether that is news: there were
     * failures to forget, or nothing on record knew of this backup. `status`
     * reads only the record, and said NOT BACKED UP about a target `run` would
     * not touch because its backup was there.
     */
    sawBackup(target: string, at: Date, fulfils = false): boolean {
        const current = this.state.get(target) ?? NO_HISTORY;
        const lastSuccessAt = latestBackup(current.lastSuccessAt, at, this.now());
        const unknown = lastSuccessAt?.getTime() !== current.lastSuccessAt?.getTime();
        this.state.set(target, {
            ...(fulfils ? NO_HISTORY : current),
            lastSuccessAt,
            seenAt: latestBackup(current.seenAt, at, this.now()),
            // Of one that somebody else made nothing is known.
            flaw: unknown ? null : current.flaw,
        });
        return fulfils && (unknown || current.failures > 0 || current.lastError !== null || current.startedOver);
    }

    /** Forget the backup that was seen in the archive when it is `gone` from there. The next `rehydrate` goes by the reports then. */
    unsee(target: string, gone: (at: Date | null) => boolean): void {
        const current = this.state.get(target);
        if (current !== undefined && gone(current.seenAt)) {
            this.state.set(target, { ...current, seenAt: null });
        }
    }

    /** Take back when the target last backed up: it is a snapshot with nothing in it. */
    disown(target: string): void {
        this.state.set(target, { ...(this.state.get(target) ?? NO_HISTORY), lastSuccessAt: null, seenAt: null });
    }

    /** Whether the target's failures are past the point where a retry was going to fix it: an error, no longer a warning. */
    alarming(target: string): boolean {
        const { failures, lastSuccessAt } = this.state.get(target) ?? NO_HISTORY;
        return failures >= ALARM_FAILURES || (failures > 0 && lastSuccessAt === null);
    }

    /** Note that the run reports of a target cannot be read. What is known of it stays. */
    unreadable(target: string): void {
        this.unread.add(target);
    }

    /** `describeLastSuccess` for a target, which claims nothing about a history that cannot be read. */
    describeLast(target: string, now: Date): string {
        const last = this.lastSuccessFor(target);
        return last === null && this.unread.has(target)
            ? "when it was last backed up is not known, because its run history cannot be read"
            : describeLastSuccess(last, now);
    }

    /** The same in a few words, for a line that names several targets. */
    lastInShort(target: string, now: Date): string {
        const last = this.lastSuccessFor(target);
        if (last === null) {
            return this.unread.has(target) ? "last backup not known" : "never backed up";
        }
        return isAhead(last, now) ? "last backup dated in the future" : `last backup ${formatDuration(now.getTime() - last.getTime())} ago`;
    }

    /** Whether the last backup of a target was saved with a problem. */
    isFlawed(target: string): boolean {
        return this.flawOf(target) !== null;
    }

    /** What is wrong with the last backup of a target, empty when it is not known here, or null when nothing is. */
    flawOf(target: string): string | null {
        return this.state.get(target)?.flaw ?? null;
    }

    /** When a target last completed a backup, or null when none is on record. */
    lastSuccessFor(target: string): Date | null {
        return this.state.get(target)?.lastSuccessAt ?? null;
    }

    /** The same, as far as it says whether a schedule window has its backup: null as well when that is in an archive that was given up. */
    fulfilledFor(target: string): Date | null {
        return this.isStartedOver(target) ? null : this.lastSuccessFor(target);
    }

    /** Whether somebody has begun a new archive for a target, and there is no backup in it yet. */
    isStartedOver(target: string): boolean {
        return this.state.get(target)?.startedOver === true;
    }

    /** Why the last run of a target failed, or null. */
    lastErrorFor(target: string): string | null {
        return this.state.get(target)?.lastError ?? null;
    }

    /** When that was, or null. */
    lastErrorAtFor(target: string): Date | null {
        return this.state.get(target)?.lastErrorAt ?? null;
    }

    /** Consecutive failures currently recorded for a target. */
    failuresFor(target: string): number {
        return this.state.get(target)?.failures ?? 0;
    }

    /** The instant before which the target must not be retried, or null when no backoff is active. */
    untilFor(target: string): Date | null {
        const current = this.state.get(target) ?? NO_HISTORY;
        return this.triesNow(target) ? null : backoffUntil(current.failures, current.anchor, this.now());
    }
}

/** Everything the tick loop needs - every seam injectable for tests. */
export interface SchedulerDeps {
    /** Enabled targets in config document order. */
    targets: readonly ResolvedTarget[];
    /** Logger. */
    log: Logger;
    /** Clock. */
    now: () => Date;
    /** Milliseconds between ticks. Default 30000. */
    tickMs?: number;
    /** Run one target now and return its (already persisted) report. */
    runTarget: (target: ResolvedTarget) => Promise<TargetRunReport>;
    /**
     * When a target last fulfilled a schedule window - the time of its newest
     * complete snapshot, or for a mirror target (which writes none) the start
     * of its newest completed run. Called once per target, then cached from the
     * reports the loop itself produces.
     */
    lastFulfilledAt: (target: ResolvedTarget) => Promise<Date | null>;
    /** Told when somebody else turns out to have made the backup of this window, so that `runTarget` is not called. */
    notDue?: (target: ResolvedTarget) => void;
    /**
     * Persist a report for a target whose run left no report of its own, and
     * feed the backoff tracker with it. Used by BOTH failure paths in the tick -
     * the due-check failure (`due-check-failed`) and an unexpected throw out of
     * `runTarget` (`run-threw`): without it a target whose archive host is
     * unreachable, or whose rsync is unusable, would leave no record at all, so
     * `status` would keep reporting the last success forever.
     */
    recordOutcome: (target: ResolvedTarget, status: RunStatus, reason: RunReason, error: string) => Promise<void>;
    /** The shared backoff tracker (rehydrated by the engine before the loop starts). */
    backoff: BackoffTracker;
    /**
     * Read a target's run reports into `backoff` again. Another backupkit on
     * this host (the `run` a failure line advises) may have made the backup this
     * process still thinks is missing, or have dealt with a problem of the last one. Asked when a line is about to say so, on
     * every tick that a due target waits after a failure, on every tick while the
     * last backup is dated in the future, and before a run. Resolves to the number
     * of runs in them that are dated in the future.
     * Omitted, what this process knows is taken as it is.
     */
    refresh?: (target: ResolvedTarget) => Promise<number>;
    /**
     * Whether what a target last failed on has been repaired since. Asked on every tick that a due target waits
     * after a failure, so it may look at this machine only, not at a server.
     */
    repaired?: (target: ResolvedTarget) => Promise<boolean>;
    /**
     * Whether the run reports on disk say that somebody has begun a new archive with `--force` that has no backup yet. Asked every
     * few minutes for a target that has its backup, so it may not look at the archive: next to a dead share that took ten seconds.
     */
    startedOver?: (target: ResolvedTarget) => Promise<boolean>;
    /**
     * When each target was last reported as not backed up BEFORE the loop
     * started (epoch ms): the opening pass of `start --force` prints its own
     * rows, and the first tick is not to repeat them.
     */
    saidAt?: ReadonlyMap<string, number>;
    /**
     * Whether the machine can reach this target's backup server right now -
     * link, DNS, then one TCP connect to the ssh port (`ssh/reach.ts`).
     * Omitted, every target is assumed reachable and dialled as before.
     * A `false` answer SKIPS the target with no report and no backoff, so it
     * must only ever be false when dialling provably cannot work.
     */
    reachable?: (target: ResolvedTarget) => Promise<ReachResult>;
}

/**
 * The foreground scheduler loop: an immediate tick at startup (catch-up),
 * then one tick every 30 s recomputing due-ness for every enabled target from
 * the wall clock (self-heals across sleep/NTP). Due targets run sequentially
 * in config order. `stop()` ends the loop after the current tick; aborting an
 * in-flight transfer is the engine's AbortController, not ours.
 */
export class Scheduler {
    /** Injected dependencies. */
    private readonly deps: SchedulerDeps;

    /** Cached last-fulfilled time per target (avoids per-tick store I/O). */
    private readonly newestCache = new Map<string, Date | null>();

    /** Targets whose last backup is dated in the future, as the clock was ahead when it was made, and what was known when the archive was last asked: the window, and how many such runs the reports have. */
    private readonly dated = new Map<string, string>();

    /** When the reports of a target that has its backup were last looked at (epoch ms). */
    private readonly lookedAt = new Map<string, number>();

    /** True once stop() was called; the loop exits at the next check. */
    private stopping = false;

    /** Wakes the sleeping loop early on stop(). */
    private wake: (() => void) | null = null;

    /** Targets whose backup server answered at least once in this process - an outage after that may be a blip. */
    private readonly reached = new Set<string>();

    /** Ongoing outage per target: when it began (epoch ms), and whether it has been logged. */
    private readonly unreachable = new Map<string, { since: number; logged: boolean }>();

    /** When each target that is behind last said so (epoch ms); absent while it is backed up. */
    private readonly alertedAt: Map<string, number>;

    /**
     * Per-target lock-held detail currently logged, and how many ticks it has
     * held for. Same edge-triggering as `unreachable`, for the same reason: a
     * target blocked behind a lock is re-tried every tick, and the field report
     * that prompted this was hundreds of identical warn lines.
     */
    private readonly lockHeld = new Map<string, { detail: string; ticks: number }>();

    /** The targets of which a run ended in this tick, whether it saved a backup or failed. */
    private readonly ended = new Set<string>();

    /** Construct the loop over its dependencies. */
    constructor(deps: SchedulerDeps) {
        this.deps = deps;
        this.alertedAt = new Map(deps.saidAt);
    }

    /** Run the loop until `stop()`; resolves after the in-flight tick completes. */
    async start(): Promise<void> {
        const tickMs = this.deps.tickMs ?? TICK_MS;
        while (!this.stopping) {
            await this.tick();
            if (this.stopping) {
                break;
            }
            await new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, tickMs);
                this.wake = () => {
                    clearTimeout(timer);
                    resolve();
                };
            });
            this.wake = null;
        }
    }

    /** End the loop: the sleeping wait wakes immediately; an in-flight tick finishes first. */
    stop(): void {
        this.stopping = true;
        this.wake?.();
    }

    /** One tick: run every due target sequentially in config order, and then say where all of them stand. */
    private async tick(): Promise<void> {
        this.ended.clear();
        for (const target of this.deps.targets) {
            if (this.stopping) {
                return;
            }
            if (target.enabled) {
                await this.tickTarget(target);
            }
        }
        await this.verdict();
    }

    /**
     * After a tick in which a run ended: one line about ALL targets, so that the
     * last line on the screen answers "is everything backed up?". The lines
     * above it are each about one target, and the hourly successes of one pushed
     * the failure of another off the screen. With a single target its own line
     * is the answer, and so is that of the only target that is behind.
     */
    private async verdict(): Promise<void> {
        const { backoff, log } = this.deps;
        const now = this.deps.now();
        const targets = this.deps.targets.filter((target) => target.enabled);
        if (this.ended.size === 0 || targets.length < 2) {
            return;
        }
        const behind = targets.filter((target) => isDue(target.schedule, backoff.fulfilledFor(target.name), now));
        if (behind.length > 0) {
            if (behind.length === 1 && this.ended.size === 1 && this.ended.has(behind[0].name)) {
                return;
            }
            const alarm = behind.some((target) => backoff.alarming(target.name) || isOverdue(target.schedule, backoff.fulfilledFor(target.name), now));
            const who = firstFew(behind.map((target) => `${target.name} (${backoff.lastInShort(target.name, now)})`));
            log[alarm ? "error" : "warn"](`${alarm ? "NOT BACKED UP" : "not backed up yet"}: ${who} - ${behind.length} of ${targets.length} targets`);
            return;
        }
        const next = Math.min(...targets.map((target) => nextDueAt(target.schedule, backoff.fulfilledFor(target.name), backoff.untilFor(target.name), now).getTime()));
        const all = `${targets.length === 2 ? "both" : `all ${targets.length}`} targets are backed up`;
        const when = `next backup in ${formatDuration(next - now.getTime())}`;
        // Somebody may have dealt with it meanwhile, in another process: `prune --force` accepts a source that has shrunk.
        for (const target of targets.filter(({ name }) => backoff.isFlawed(name))) {
            await this.deps.refresh?.(target);
        }
        const flawed = targets.map((target) => target.name).filter((name) => backoff.isFlawed(name));
        if (flawed.length > 0) {
            const why = (flawed.length === 1 && backoff.flawOf(flawed[0])) || "see `backupkit status`";
            log.warn(`${all}, ${when} - but look at ${firstFew(flawed)}: ${why}`);
        } else {
            log.success(`${all} - ${when}`);
        }
    }

    /** One target's share of a tick: decide whether it is due, run it, and keep it audible while it is behind. */
    private async tickTarget(target: ResolvedTarget): Promise<void> {
        const { backoff } = this.deps;
        const now = this.deps.now();
        // `prune --force` deletes such a snapshot, in another process. In the
        // window of its date this one went on believing that it had its backup, and
        // said nothing. So the reports are read on every tick until that time has
        // come, and the archive is asked again when one of those runs is gone from
        // them, and once in every window.
        const ahead = [this.newestCache.get(target.name), backoff.lastSuccessFor(target.name)].some((at) => at != null && isAhead(at, now));
        const known = this.dated.get(target.name);
        if (ahead || known !== undefined) {
            const runs = await this.deps.refresh?.(target);
            const state = ahead ? `${windowIndex(target.schedule, now)}:${runs}` : undefined;
            if (state !== known) {
                if (state === undefined) {
                    this.dated.delete(target.name);
                } else {
                    this.dated.set(target.name, state);
                }
                this.newestCache.delete(target.name);
            }
        }
        // `run <target> --force` begins a new archive, in another process: when that is cut off, this one goes on with it. It did
        // nothing before the next window, a month later on a monthly schedule.
        const cached = this.newestCache.get(target.name);
        if (cached !== undefined && !isDue(target.schedule, cached, now) && Math.abs(now.getTime() - (this.lookedAt.get(target.name) ?? 0)) >= RELOOK_MS) {
            this.lookedAt.set(target.name, now.getTime());
            if ((await this.deps.startedOver?.(target)) === true) {
                await this.deps.refresh?.(target);
                if (backoff.isStartedOver(target.name)) {
                    this.newestCache.delete(target.name);
                }
            }
        }
        // Respect the failure backoff BEFORE any remote work. A backed-off
        // target must not be LISTED or run: the due-check listing is an ssh
        // round-trip for push targets, so gating backoff only before
        // runTarget (as this used to) let an unreachable remote fail that
        // listing on every 30 s tick - spamming a failure and driving the
        // count to the 6 h ceiling instead of actually spacing retries out.
        let until = backoff.untilFor(target.name);
        if (until !== null && now.getTime() < until.getTime() && isDue(target.schedule, backoff.fulfilledFor(target.name), now)) {
            // Somebody may have repaired it and made the backup by hand. That
            // ends the wait, or the windows after it go by without one.
            await this.deps.refresh?.(target);
            // The line about the failure says to run `ssh-add`. That went unnoticed for up to 6 hours.
            if ((await this.deps.repaired?.(target)) === true) {
                backoff.tryNow(target.name);
            }
            until = backoff.untilFor(target.name);
        }
        if (until !== null && now.getTime() < until.getTime()) {
            // Said at once by a freshly started process, which would otherwise
            // sit out an inherited backoff of up to 6 h in silence. Not when an
            // extra run by hand is what failed: this window has its backup.
            if (isDue(target.schedule, backoff.fulfilledFor(target.name), now)) {
                await this.behind(target);
            }
            return;
        }
        let newest = this.newestCache.get(target.name);
        // A target that is not due needs no network, so an outage is none of
        // its business: no probe, no line.
        if (newest !== undefined && !isDue(target.schedule, newest, now)) {
            this.alertedAt.delete(target.name);
            return;
        }
        if (!(await this.reachableNow(target))) {
            return;
        }
        if (newest !== undefined) {
            // Somebody may have made this window's backup by hand meanwhile, and
            // put the disk away again: running it now would only fail.
            await this.deps.refresh?.(target);
            const made = backoff.fulfilledFor(target.name);
            if (made !== null && !isDue(target.schedule, made, now)) {
                newest = made;
                this.newestCache.set(target.name, made);
            }
        } else {
            try {
                newest = await this.deps.lastFulfilledAt(target);
            } catch (error) {
                // Ctrl-C ended the look itself.
                if (this.stopping) {
                    return;
                }
                // A failed due check is a FAILED RUN, not a quiet skip. For a
                // push target this listing is an ssh round-trip, so every
                // persistent condition (archive host down, key revoked, jail
                // script renamed) lands here - and a warn-and-continue left no
                // report, so consecutiveFailures stayed 0, backoff never
                // engaged, and `status` reported the last success forever
                // while nothing ran for weeks.
                //
                // Level follows the CAUSE. A dropped link is a warning - the
                // next tick retries it and no human action exists; a permanent
                // failure (refused key, changed host key) is an error, because
                // it will still be there tomorrow.
                await this.recordFailure(
                    target,
                    "due-check-failed",
                    error,
                    "backup FAILED, could not reach the backup server - will retry",
                    "backup FAILED, could not list the snapshots",
                );
                return;
            }
            this.newestCache.set(target.name, newest);
        }
        if (!isDue(target.schedule, newest, now)) {
            // Whatever kept it from this backup is over, and the next time is news.
            this.alertedAt.delete(target.name);
            this.lockHeld.delete(target.name);
            this.deps.notDue?.(target);
            return;
        }
        try {
            const report = await this.deps.runTarget(target);
            this.clearLockHeld(target.name, report);
            if (report.status === "success" || report.status === "warning" || report.status === "failed") {
                this.ended.add(target.name);
            }
            if (report.status === "success" || report.status === "warning") {
                this.alertedAt.delete(target.name);
                // The run's own start time, not its snapshot name: a snapshot
                // is named for exactly that instant, and a mirror run has no
                // name at all. An unparseable time is dropped rather than
                // cached - an Invalid Date compares false against every
                // window, so caching one would make this target due on every
                // 30 s tick for the rest of the process's life.
                const fulfilled = new Date(report.startedAt);
                if (Number.isNaN(fulfilled.getTime())) {
                    this.newestCache.delete(target.name);
                } else {
                    this.newestCache.set(target.name, fulfilled);
                }
            } else if (report.status === "skipped" && report.reason === "window") {
                // Something this loop did not create already fulfils the
                // window (a manual run, --force, or another writer): drop the
                // stale cache so the next tick re-reads instead of re-entering
                // the pipeline every 30 s for the rest of the window.
                this.newestCache.delete(target.name);
            } else if (report.status === "failed") {
                this.said(target.name, backoff.alarming(target.name));
            } else if (report.status === "skipped") {
                // The disk guard: the pipeline logs the transition once and
                // then skips silently on every re-check.
                if (this.alertedAt.has(target.name)) {
                    await this.behind(target, report.error ?? "skipped");
                } else {
                    this.said(target.name, true);
                }
            }
        } catch (error) {
            if (isBackupkitError(error) && error.code === "lock-held") {
                await this.noteLockHeld(target, error.message);
                return;
            }
            // Same silent failure as the due-check catch above, on its
            // sibling path: this logged and wrote NO report, so
            // consecutiveFailures stayed 0, backoff never engaged, and
            // `status` reported the last success forever while nothing ran.
            // Reachable whenever the local rsync becomes unusable
            // (uninstalled, downgraded below the 3.2.5 floor, sandboxed away
            // by ProtectSystem=strict), when the report write inside the
            // pipeline fails, or on any unexpected throw.
            //
            // Same cause-based level as every other failure line. Most of what
            // lands here really is a backupkit bug, but not all: an SshError
            // can reach it from a path that does not catch, and calling a
            // dropped link "an unexpected error inside backupkit" sends the
            // reader hunting a bug that is not there.
            await this.recordFailure(
                target,
                "run-threw",
                error,
                "backup FAILED on a temporary problem - will retry",
                "backup FAILED on an unexpected error inside backupkit",
            );
        }
    }

    /** Log a failure this loop caught itself, at the level its cause deserves, and record it as a failed run. */
    private async recordFailure(
        target: ResolvedTarget,
        reason: RunReason,
        error: unknown,
        transientMessage: string,
        permanentMessage: string,
    ): Promise<void> {
        const { log } = this.deps;
        this.ended.add(target.name);
        const message = describeError(error);
        const transient = isTransientFailure(error);
        log[transient ? "warn" : "error"](transient ? transientMessage : permanentMessage, {
            target: target.name,
            error: message,
        });
        // A failing state dir must never end the daemon loop.
        await this.deps.recordOutcome(target, "failed", reason, message).catch((writeError) => {
            log.error("could not record this failure - backupkit status will not show it", {
                target: target.name,
                error: describeError(writeError),
            });
        });
        this.said(target.name, this.deps.backoff.alarming(target.name));
    }

    /**
     * Start the reminder clock at a line just logged about a target that is
     * behind. A warning never RESTARTS it: a target whose reason keeps changing -
     * failed, then locked, then offline - would put its next error off by
     * REMIND_MS each time, and `logging.level: "error"` shows only those.
     */
    private said(target: string, error: boolean): void {
        if (error || !this.alertedAt.has(target)) {
            this.alertedAt.set(target, this.deps.now().getTime());
        }
    }

    /** Whether a line about this target being behind is younger than REMIND_MS. */
    private saidLately(target: string): boolean {
        const now = this.deps.now().getTime();
        const last = this.alertedAt.get(target);
        // Dated ahead of now, the last line was logged by a clock that was
        // wrong: waiting for it to come round is silence for as long as that.
        return last !== undefined && last <= now && now - last < REMIND_MS;
    }

    /**
     * Say that a target is due and not backed up, at most once per REMIND_MS.
     * Without a `why` it is the failure on record, read again just now.
     */
    private async behind(target: ResolvedTarget, why?: string): Promise<void> {
        if (this.saidLately(target.name) || !(await this.stillBehind(target))) {
            return;
        }
        const { backoff, log } = this.deps;
        const now = this.deps.now();
        this.alertedAt.set(target.name, now.getTime());
        const until = why === undefined ? backoff.untilFor(target.name) : null;
        const failedAt = why === undefined ? backoff.lastErrorAtFor(target.name) : null;
        log.error(`NOT BACKED UP${until === null ? "" : `, next try in ${formatDuration(Math.max(0, until.getTime() - now.getTime()))}`} - ${backoff.describeLast(target.name, now)}`, {
            target: target.name,
            // Not the reason alone, and not the date of it: right after an `ssh-add` both read as if the key were still missing.
            error: `${failedAt === null ? "" : `last tried ${formatDuration(now.getTime() - failedAt.getTime())} ago: `}${why ?? backoff.lastErrorFor(target.name) ?? "waiting after the last failure"}`,
        });
    }

    /**
     * Whether a target really lacks this window's backup, asked before any line
     * says so. A backup made by hand next to this process is in the run reports
     * and not in its memory: it went on saying NOT BACKED UP, with the date of
     * the day before, every REMIND_MS. The reports are read only while memory
     * says the target is behind, so once they settle it a tick costs nothing.
     */
    private async stillBehind(target: ResolvedTarget): Promise<boolean> {
        /** What the tracker knows right now. */
        const due = (): boolean => isDue(target.schedule, this.deps.backoff.fulfilledFor(target.name), this.deps.now());
        if (due()) {
            await this.deps.refresh?.(target);
        }
        if (due()) {
            return true;
        }
        this.alertedAt.delete(target.name);
        this.unreachable.delete(target.name);
        return false;
    }

    /**
     * Whether this target's backup server is reachable. An outage is logged
     * when it has lasted BLIP_MS - or at once in a process that has never
     * reached the server, where silence would read as "all is well" - then
     * repeated by `behind`, and closed with one line.
     *
     * An unreachable server is NOT recorded as a failed run. A run that never
     * happened because the network was down is not evidence about the target,
     * and recording it as one is what turned a night of dropped Wi-Fi into a
     * wall of ERROR lines climbing to the 6 h backoff ceiling - so that when
     * the link came back, the backup that could finally run was still an hour
     * from being attempted. Skipping leaves the backoff untouched, so the very
     * next tick after the network returns runs the missed window.
     *
     * The probe can only DELAY a backup, never stop one, and it never decides
     * a failure is permanent: an answering-but-refusing host passes it, so
     * every real condition still reaches ssh and its classifier.
     */
    private async reachableNow(target: ResolvedTarget): Promise<boolean> {
        if (this.deps.reachable === undefined) {
            return true;
        }
        const { log, backoff } = this.deps;
        const result = await this.deps.reachable(target);
        const at = this.deps.now().getTime();
        const outage = this.unreachable.get(target.name) ?? { since: at, logged: false };
        if (result.ok) {
            this.reached.add(target.name);
            this.unreachable.delete(target.name);
            if (outage.logged) {
                log.info("backup server is reachable again - resuming", { target: target.name });
            }
            return true;
        }
        this.unreachable.set(target.name, outage);
        // Absolute, so a clock that is set back cannot put the line off.
        if (!outage.logged && Math.abs(at - outage.since) < BLIP_MS && this.reached.has(target.name)) {
            return false;
        }
        // Already said to be behind, and due to be said again: one line, not
        // this warning and then the same as an error on the next tick.
        if (outage.logged || (this.alertedAt.has(target.name) && !this.saidLately(target.name))) {
            outage.logged = true;
            await this.behind(target, `the backup server is not reachable: ${result.detail}`);
        } else if (await this.stillBehind(target)) {
            outage.logged = true;
            const now = this.deps.now();
            this.said(target.name, false);
            log.warn(
                `backup server not reachable, waiting for it - ${backoff.describeLast(target.name, now)}`,
                { target: target.name, kind: result.failure ?? "unknown", error: result.detail },
            );
        }
        return false;
    }

    /**
     * Report a target skipped behind somebody else's lock: once when the
     * episode starts, once as an error when no ordinary concurrent run could
     * still explain it, and from then on every REMIND_MS.
     *
     * A lock held by a real concurrent run clears in minutes and is nobody's
     * problem; one still there after LOCK_HELD_ESCALATE_TICKS is a target that
     * has stopped backing up, and the operator has to be told which command
     * clears it. With `--force`: what plain `unlock` clears, a run clears too.
     */
    private async noteLockHeld(held: ResolvedTarget, detail: string): Promise<void> {
        const target = held.name;
        const seen = this.lockHeld.get(target);
        const ticks = (seen?.ticks ?? 0) + 1;
        this.lockHeld.set(target, { detail, ticks });
        const now = this.deps.now();
        if (seen === undefined || seen.detail !== detail) {
            this.said(target, false);
            this.deps.log.warn("skipped, the archive is locked", { target, error: detail });
            return;
        }
        if (ticks === LOCK_HELD_ESCALATE_TICKS) {
            if (!(await this.stillBehind(held))) {
                return;
            }
            this.alertedAt.set(target, now.getTime());
            this.deps.log.error(
                `NOT BACKED UP, still blocked by a lock - ${this.deps.backoff.describeLast(target, now)}`,
                {
                    target,
                    error: detail,
                    hint: `\`backupkit unlock ${target}\` says who holds it, and clears it when that one is gone`,
                },
            );
            return;
        }
        await this.behind(held, detail);
    }

    /**
     * The target got through to a run: end any lock-held episode, logging its
     * edge. The run is over by now, so it says "backing up again" only of one
     * that did - right under a line saying it FAILED that was not true.
     */
    private clearLockHeld(target: string, report: TargetRunReport): void {
        if (this.lockHeld.delete(target)) {
            const saved = report.status === "success" || report.status === "warning";
            const outcome = report.reason === "window" ? " - the other run made this backup" : saved ? " - backing up again" : "";
            this.deps.log.info(`the destination lock cleared${outcome}`, { target });
        }
    }
}
