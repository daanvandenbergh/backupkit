/**
 * UTC schedule-window math for all five intervals (minute, hour, day, week,
 * month). Every boundary is UTC; the host timezone never influences a result.
 * Months use months-since-epoch indexing (calendar months), never a day-count
 * approximation. Pure: no clocks, no I/O - callers pass `now` explicitly.
 */

import { CLOCK_SLACK_MS } from "./format.js";

/** Schedule window unit. "month" means calendar months in UTC. */
export type Interval = "minute" | "hour" | "day" | "week" | "month";

/** Weekday short name, Monday-first. */
export type Weekday = "mon" | "tue" | "wed" | "thu" | "fri" | "sat" | "sun";

/**
 * Resolved schedule shape consumed by the window math: every field filled
 * (config resolution supplies the defaults). `config/types.ts` re-exports this
 * as `ScheduleConfig` - one source of truth for the shape.
 */
export interface ScheduleSpec {
    /** Window unit. Required. */
    interval: Interval;
    /** Run once every N intervals. Positive integer, default 1. */
    intervalCount: number;
    /** "HH:MM" UTC anchor within the window. Always "00:00" (never meaningful) for minute/hour. */
    at: string;
    /** Week anchor day. Only meaningful for interval "week". */
    on: Weekday;
    /** Anchor day-of-month, 1-28. Only meaningful for interval "month". */
    dayOfMonth: number;
}

/** Milliseconds per minute. */
const MINUTE_MS = 60_000;

/** Milliseconds per hour. */
export const HOUR_MS = 3_600_000;

/** Milliseconds per day. */
const DAY_MS = 86_400_000;

/** Weekday name -> index, Monday = 0. */
const WEEKDAY_INDEX: Record<Weekday, number> = { mon: 0, tue: 1, wed: 2, thu: 3, fri: 4, sat: 5, sun: 6 };

/** Whole UTC minutes since the Unix epoch (floor). */
export function minutesSinceEpoch(date: Date): number {
    return Math.floor(date.getTime() / MINUTE_MS);
}

/** Whole UTC hours since the Unix epoch (floor). */
export function hoursSinceEpoch(date: Date): number {
    return Math.floor(date.getTime() / HOUR_MS);
}

/** Whole UTC days since the Unix epoch (floor). */
export function daysSinceEpoch(date: Date): number {
    return Math.floor(date.getTime() / DAY_MS);
}

/**
 * Calendar months since the Unix epoch: (utcYear - 1970) * 12 + utcMonth.
 * The month-window primitive - month length and leap years are irrelevant
 * by construction.
 */
export function monthsSinceEpoch(date: Date): number {
    return (date.getUTCFullYear() - 1970) * 12 + date.getUTCMonth();
}

/**
 * The latest epoch-day index at or before day 0 that falls on the given
 * weekday - the fixed anchor from which week indices are counted. Day 0
 * (1970-01-01) was a Thursday.
 */
function weekAnchorDayZero(on: Weekday): number {
    const thursday = 3;
    return -((((thursday - WEEKDAY_INDEX[on]) % 7) + 7) % 7);
}

/** Whole weeks since the fixed `on`-day anchor at/before the epoch (floor). */
export function weeksSinceEpoch(date: Date, on: Weekday): number {
    return Math.floor((daysSinceEpoch(date) - weekAnchorDayZero(on)) / 7);
}

/** Parse a validated "HH:MM" anchor into milliseconds past midnight UTC. */
function atOffsetMs(at: string): number {
    const [hours, minutes] = at.split(":");
    return Number(hours) * HOUR_MS + Number(minutes) * MINUTE_MS;
}

/** How far after its calendar start a window's anchor lies: `at`, plus `dayOfMonth - 1` days for months. */
function anchorOffsetMs(schedule: ScheduleSpec): number {
    switch (schedule.interval) {
        case "minute":
        case "hour":
            return 0;
        case "day":
        case "week":
            return atOffsetMs(schedule.at);
        case "month":
            return (schedule.dayOfMonth - 1) * DAY_MS + atOffsetMs(schedule.at);
    }
}

/**
 * The schedule window index containing `date`. Consecutive windows have
 * consecutive indices; two dates share a window iff their indices are equal.
 *
 * A window runs from its anchor to the NEXT anchor, never from midnight to
 * midnight. When it did, a daily 22:00 backup that was missed - the laptop lid
 * was shut, the server was down - was forgotten two hours later: at 00:00 a new
 * window began whose anchor lay ahead, so the target was "not due" until 22:00,
 * when the lid was shut again. That went on for ever, without one log line.
 */
export function windowIndex(schedule: ScheduleSpec, moment: Date): number {
    const date = new Date(moment.getTime() - anchorOffsetMs(schedule));
    const count = schedule.intervalCount;
    switch (schedule.interval) {
        case "minute":
            return Math.floor(minutesSinceEpoch(date) / count);
        case "hour":
            return Math.floor(hoursSinceEpoch(date) / count);
        case "day":
            return Math.floor(daysSinceEpoch(date) / count);
        case "week":
            return Math.floor(weeksSinceEpoch(date, schedule.on) / count);
        case "month":
            return Math.floor(monthsSinceEpoch(date) / count);
    }
}

/**
 * The CALENDAR start of the window with the given index, before its anchor
 * offset: the first minute, hour, or day of the window; the window's first `on`
 * day at 00:00 for weeks; 00:00 UTC on the 1st of the window's first month for
 * months.
 */
export function windowStart(schedule: ScheduleSpec, index: number): Date {
    const count = schedule.intervalCount;
    switch (schedule.interval) {
        case "minute":
            return new Date(index * count * MINUTE_MS);
        case "hour":
            return new Date(index * count * HOUR_MS);
        case "day":
            return new Date(index * count * DAY_MS);
        case "week":
            return new Date((weekAnchorDayZero(schedule.on) + index * count * 7) * DAY_MS);
        case "month": {
            const months = index * count;
            const year = 1970 + Math.floor(months / 12);
            const month = ((months % 12) + 12) % 12;
            return new Date(Date.UTC(year, month, 1));
        }
    }
}

/**
 * The window's anchor moment - its first instant, from which its run is due:
 * the window start for minute/hour; the window's first day at `at` for
 * day; the window's first `on` day at `at` for week; the window's first
 * month's `dayOfMonth` at `at` for month.
 */
export function windowAnchor(schedule: ScheduleSpec, index: number): Date {
    return new Date(windowStart(schedule, index).getTime() + anchorOffsetMs(schedule));
}

/**
 * Whether a run is due: true when no snapshot exists in the current window
 * (`newest` is the parsed time of the newest complete snapshot, or null when
 * none exists). A window begins at its anchor, so one that was missed stays due
 * until the next begins. Failure backoff is the engine's, not ours.
 *
 * A snapshot that lies a moment ahead is the one just made, by a clock that was
 * set back since. Called due, it became a failure: the new one would sort before it.
 */
export function isDue(schedule: ScheduleSpec, newest: Date | null, now: Date): boolean {
    const ahead = (newest?.getTime() ?? 0) - now.getTime();
    if (ahead > 0 && ahead <= CLOCK_SLACK_MS) {
        return false;
    }
    return newest === null || windowIndex(schedule, newest) !== windowIndex(schedule, now);
}
